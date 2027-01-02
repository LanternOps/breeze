import { render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import TicketConversation from './TicketConversation';
import type { TicketDetail } from './ticketConfig';

// The real feed, not a mock: the duplicate opening only shows with both halves.
const opening = 'The print spooler keeps stopping. I am restarting it now.';

function technicianStartedTicket(): TicketDetail {
  return {
    id: 'tk-1', orgId: 'org-1', subject: 'Printer', status: 'open', priority: 'normal',
    // The API stores the technician's first message as the description too.
    description: opening, submitterName: 'Dana Reyes', submitterEmail: null, submittedBy: null,
    createdAt: '2026-12-13T10:00:00Z', mergedIntoTicketId: null, continuedAs: null,
    assist: {
      entryPoint: 'technician', startedBy: { name: 'Sam Tech' }, live: null, wantsPerson: false, blocking: false,
      ownerDisplayName: 'dreyes', deviceHostname: 'FRONT-DESK', contactHint: null, hasConversation: true,
    },
    comments: [{
      id: 'c-open', userId: 'u-sam', portalUserId: null, authorName: 'Sam Tech', authorType: 'user',
      channel: 'console', authorRole: 'technician', commentType: 'comment', content: opening,
      isPublic: true, oldValue: null, newValue: null, createdAt: '2026-12-13T10:00:00Z',
    }],
    alertLinks: [],
  } as unknown as TicketDetail;
}

it('a technician-started ticket in the dock shows the opening once, as the technician', () => {
  render(
    <div data-testid="dock-thread">
      <TicketConversation
        compact ticket={technicianStartedTicket()} merged={false} canWrite={false} mergedFromNumbers={{}}
        canManageAnyComment={false} onSaveDescription={vi.fn()}
      />
    </div>,
  );
  const thread = screen.getByTestId('dock-thread');
  expect(within(thread).getAllByText(opening)).toHaveLength(1);
  expect(screen.getByTestId('ticket-started-by')).toHaveTextContent('Sam Tech started this request');
  expect(screen.getByTestId('ticket-comment-c-open')).toHaveTextContent('Sam Tech');
  // Nothing is drawn as the requester's: no description card, no Requester tag, not the requester's name.
  expect(screen.queryByTestId('ticket-description-message')).toBeNull();
  expect(within(thread).queryByText('Requester')).toBeNull();
  expect(screen.queryByTestId(/^ticket-comment-requester-/)).toBeNull();
  expect(within(thread).queryByText('Dana Reyes')).toBeNull();
});
