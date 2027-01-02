import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import TicketConversation from './TicketConversation';

vi.mock('./TicketFeed', () => ({
  default: ({ compact }: { compact?: boolean }) => <div data-testid="feed" data-compact={compact || undefined} />,
  isCustomerSide: () => false,
}));

function renderConversation(extra: Record<string, unknown>, merged = false, compact?: boolean) {
  render(
    <TicketConversation
      ticket={{
        id: 'tk-old', orgId: 'org-1', subject: 'Printer', description: 'It is offline', submitterName: 'dlopez',
        submitterEmail: null, createdAt: '2026-12-01T10:00:00Z', comments: [], mergedIntoTicketId: null, ...extra,
      } as never}
      merged={merged}
      canWrite
      compact={compact}
      onSaveDescription={vi.fn()}
      canManageAnyComment={false}
      mergedFromNumbers={{}}
    />,
  );
}

describe('TicketConversation — a continued Assist request (#13240 W05)', () => {
  it('says where the conversation continues, links there and sits above the thread', () => {
    renderConversation({ continuedAs: { ticketId: 'tk-new', ticketNumber: 'T-2026-0042' } });
    const notice = screen.getByTestId('ticket-continued-notice');
    expect(notice).toHaveTextContent('This conversation continues on ticket T-2026-0042.');
    const link = screen.getByTestId('ticket-continued-link');
    expect(link).toHaveAttribute('href', '/tickets/tk-new');
    expect(link).toHaveTextContent('Open T-2026-0042');
    // Before the description, which comes before the feed and the reply box.
    const description = screen.getByTestId('ticket-description-message');
    expect(notice.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('falls back to a short id when the ticket has no number', () => {
    renderConversation({ continuedAs: { ticketId: 'abcdef12-0000-4000-8000-000000000000', ticketNumber: null } });
    expect(screen.getByTestId('ticket-continued-notice')).toHaveTextContent('continues on ticket abcdef12.');
  });

  it('shows nothing when the ticket is the live one', () => {
    renderConversation({ continuedAs: null });
    expect(screen.queryByTestId('ticket-continued-notice')).toBeNull();
  });

  it('leaves a merged tombstone to the merged banner when it points at the same ticket', () => {
    renderConversation({ continuedAs: { ticketId: 'tk-new', ticketNumber: 'T-2026-0042' }, mergedIntoTicketId: 'tk-new' }, true);
    expect(screen.queryByTestId('ticket-continued-notice')).toBeNull();
  });

  it('still shows it on a merged tombstone whose conversation moved on again', () => {
    renderConversation({ continuedAs: { ticketId: 'tk-newer', ticketNumber: 'T-2026-0043' }, mergedIntoTicketId: 'tk-new' }, true);
    expect(screen.getByTestId('ticket-continued-notice')).toHaveTextContent('T-2026-0043');
  });
});

describe('TicketConversation thread layout', () => {
  it('keeps the editable description above the full feed by default', () => {
    renderConversation({});
    const description = screen.getByTestId('ticket-description-message');
    const feed = screen.getByTestId('feed');
    expect(description).toHaveTextContent('It is offline');
    expect(description).toContainElement(screen.getByTestId('ticket-workbench-description-edit-btn'));
    expect(description.nextElementSibling).toBe(feed);
    expect(feed).not.toHaveAttribute('data-compact');
  });

  it('keeps the description read-only and passes compact mode to the feed', () => {
    renderConversation({}, false, true);
    expect(screen.getByTestId('ticket-description-message')).toHaveTextContent('It is offline');
    expect(screen.queryByTestId('ticket-workbench-description-edit-btn')).toBeNull();
    expect(screen.getByTestId('feed')).toHaveAttribute('data-compact', 'true');
  });
});

describe.each([false, true])('technician opening (compact=%s)', compact => {
  it('replaces the duplicate description with a quiet attribution', () => {
    renderConversation({ assist: { startedBy: { name: 'Sam' } } }, false, compact);
    expect(screen.getByTestId('ticket-started-by')).toHaveTextContent('Sam started this request');
    expect(screen.queryByTestId('ticket-description-message')).toBeNull();
    expect(screen.getByTestId('ticket-started-by').nextElementSibling).toBe(screen.getByTestId('feed'));
  });

  it('handles an unnamed technician', () => {
    renderConversation({ assist: { startedBy: { name: '' } } }, false, compact);
    expect(screen.getByTestId('ticket-started-by')).toHaveTextContent('A technician started this request');
  });
});
