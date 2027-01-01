// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';

const addTicketComment = vi.fn();
// The real module pulls in astro-only imports through @/lib/navigation, so it
// cannot be importActual'd here. portalAttachmentContentPath's own output is
// pinned in src/lib/api.test.ts; this stub only lets the component render.
vi.mock('@/lib/api', () => ({
  portalApi: { addTicketComment: (...args: unknown[]) => addTicketComment(...args) },
  portalAttachmentContentPath: (ticketId: string, attachmentId: string) =>
    `/api/v1/portal/tickets/${ticketId}/attachments/${attachmentId}/content`,
}));

import { TicketDetails } from './TicketDetails';
import type { TicketDetails as TicketDetailsType, TicketStatus, PortalMergedTicket } from '@/lib/api';

const ticket = (over: Partial<TicketDetailsType> = {}): TicketDetailsType => ({
  id: 't1',
  ticketNumber: 'T-1',
  subject: 'Printer offline',
  status: 'new',
  priority: 'normal',
  description: 'Drops every afternoon.',
  createdAt: '2026-08-01T00:00:00Z',
  updatedAt: '2026-08-02T00:00:00Z',
  sla: {
    firstResponseMinutes: null,
    resolutionMinutes: null,
    responseTargetMinutes: null,
    resolutionTargetMinutes: null,
    status: 'not_configured',
  },
  comments: [
    { id: 'c2', authorName: 'Tech', authorType: 'user', content: 'second', createdAt: '2026-08-02T00:00:00Z' },
    { id: 'c1', authorName: 'Maya', authorType: 'portal', content: 'first', createdAt: '2026-08-01T00:00:00Z' },
  ],
  ...over,
});

beforeEach(() => addTicketComment.mockReset());

describe('TicketDetails resolution', () => {
  it('shows the note above the conversation as plain text with its line breaks', () => {
    const note = 'Replaced the fuser.\n<script>alert(1)</script><b>bold</b>';
    const { container } = render(<TicketDetails ticket={ticket({ status: 'resolved', resolutionNote: note })} />);
    const text = screen.getByTestId('ticket-resolution-note');
    expect(text.textContent).toBe(note);
    expect(text.children).toHaveLength(0);
    expect(container.querySelector('script')).toBeNull();
    expect(text).toHaveClass('whitespace-pre-wrap', '[overflow-wrap:anywhere]');
    expect(screen.getByRole('heading', { name: 'Resolution' })).toBeTruthy();
    const activity = screen.getByRole('heading', { name: 'Activity' });
    expect(text.compareDocumentPosition(activity) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([null, undefined, '', '  '])('shows no block for note %j', (resolutionNote) => {
    render(<TicketDetails ticket={ticket({ status: 'resolved', resolutionNote })} />);
    expect(screen.queryByText('Resolution')).toBeNull();
    expect(screen.queryByTestId('ticket-resolution-note')).toBeNull();
  });
});

describe('TicketDetails opening and authors', () => {
  it.each(['Sam', ''])('shows a technician opening once for name "%s"', (name) => {
    const message = 'I can help with your printer.';
    render(<TicketDetails ticket={ticket({
      startedBy: { name },
      description: message,
      comments: [{
        id: 'c1', authorName: name, authorType: 'assist', authorRole: 'technician',
        content: message, createdAt: '2026-08-01T00:00:00Z',
      }],
    })} />);
    expect(screen.getByTestId('ticket-started-by').textContent)
      .toBe(name ? 'Sam started this request' : 'Your IT team started this request');
    expect(screen.queryByText('Description')).toBeNull();
    expect(screen.getAllByText(message)).toHaveLength(1);
    const comment = screen.getByTestId('ticket-comment').textContent;
    expect(comment).toContain(message);
    expect(comment).toContain('Your IT team');
  });

  it('keeps the description for older tickets', () => {
    render(<TicketDetails ticket={ticket()} />);
    expect(screen.getByText('Description')).toBeTruthy();
    expect(screen.getByText('Drops every afternoon.')).toBeTruthy();
    expect(screen.queryByTestId('ticket-started-by')).toBeNull();
  });

  // #14084: the requester's emailed reply on a ticket that names no login.
  it('labels a requester email with no portal login as the customer\'s, not the IT team\'s', () => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'c1', authorName: 'Pat', authorType: 'email', authorRole: 'requester', senderPortalUserId: null,
        content: 'Still offline.', createdAt: '2026-08-01T00:00:00Z',
      }],
    })} />);
    const comment = screen.getByTestId('ticket-comment').textContent;
    expect(comment).toContain('Customer email');
    expect(comment).not.toContain('Your IT team');
  });

  it.each(['Alex', ''])('identifies a participant with name "%s"', (authorName) => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'c1', authorName, authorType: 'email', authorRole: 'participant',
        content: 'Same issue here.', createdAt: '2026-08-01T00:00:00Z',
      }],
    })} />);
    const comment = screen.getByTestId('ticket-comment').textContent;
    expect(comment).toContain(authorName || 'Someone at your organization');
    expect(comment).not.toContain('You');
    expect(comment).not.toContain('Your IT team');
  });
});

describe('TicketDetails — statuses', () => {
  const ALL: TicketStatus[] = ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'];
  it.each(ALL)('renders status %s without throwing and with activity copy', (status) => {
    render(<TicketDetails ticket={ticket({ status })} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Printer offline');
    expect(screen.getByTestId('ticket-activity-status').textContent).not.toBe('');
  });

  it('hides the composer on a closed ticket and offers a new one instead', () => {
    render(<TicketDetails ticket={ticket({ status: 'closed' })} />);
    expect(screen.queryByTestId('ticket-reply-form')).toBeNull();
    expect(screen.getByTestId('ticket-closed-note')).toBeTruthy();
  });
});

describe('TicketDetails — pending approval banner (#8200)', () => {
  const budgetApproval = {
    trigger: 'budget' as const,
    ticketNumber: 'T-1',
    ask: { minutes: 60, amount: null, currencyCode: null, coverageStartsAt: null, coverageEndsAt: null },
  };

  it('server-renders no ask sentence, so no server-zone time reaches the HTML', () => {
    // RTL runs effects, so only a server render shows what the `mounted` gate
    // keeps out of the SSR HTML (the sentence formats times in the runtime zone).
    const html = renderToString(
      <TicketDetails
        ticket={ticket()}
        pendingApproval={{
          id: 'req-9',
          approval: {
            trigger: 'after_hours',
            ticketNumber: 'T-1',
            ask: { minutes: null, amount: null, currencyCode: null, coverageStartsAt: '2026-12-02T00:25:00.000Z', coverageEndsAt: '2026-12-02T02:25:00.000Z' },
          },
        }}
      />
    );
    expect(html).toContain('This ticket has work waiting for your approval');
    expect(html).not.toContain('Approve after-hours work');
  });

  it('renders the after-hours window in the viewer local time, not the server UTC', () => {
    const startIso = '2026-12-02T00:25:00.000Z';
    const endIso = '2026-12-02T02:25:00.000Z';
    // Assigning process.env.TZ in-test is best-effort only: measured here, it
    // took effect under vitest's default (forks) pool but not under
    // --pool=threads, and ci.yml warns it may not apply at all. So derive the
    // expected clock times from whichever zone is actually in effect.
    const prevTz = process.env.TZ;
    process.env.TZ = 'America/Chicago'; // UTC-6 in December, when it applies
    const clock = (iso: string, timeZone?: string) =>
      new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone });
    try {
      render(
        <TicketDetails
          ticket={ticket()}
          pendingApproval={{
            id: 'req-9',
            approval: {
              trigger: 'after_hours',
              ticketNumber: 'T-1',
              ask: {
                minutes: null,
                amount: null,
                currencyCode: null,
                coverageStartsAt: startIso,
                coverageEndsAt: endIso,
              },
            },
          }}
        />
      );
      const text = screen.getByTestId('ticket-pending-approval').textContent ?? '';
      expect(text).toContain(clock(startIso));
      expect(text).toContain(clock(endIso));
      // Discriminates only where the effective zone is not UTC (when the TZ
      // above applied, or on any non-UTC host).
      if (clock(startIso) !== clock(startIso, 'UTC')) {
        expect(text).not.toContain(clock(startIso, 'UTC'));
      }
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
  });

  it('shows a banner linking to the request when work awaits approval', () => {
    render(<TicketDetails ticket={ticket()} pendingApproval={{ id: 'req-9', approval: budgetApproval }} />);
    const banner = screen.getByTestId('ticket-pending-approval');
    expect(banner.textContent).toContain('This ticket has work waiting for your approval');
    expect(banner.textContent).toContain('Approve up to 1 h more on ticket #T-1');
    const link = screen.getByTestId('ticket-pending-approval-link') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toMatch(/\/approvals#req-9$/);
  });

  it('shows no banner without a pending approval', () => {
    const { unmount } = render(<TicketDetails ticket={ticket()} />);
    expect(screen.queryByTestId('ticket-pending-approval')).toBeNull();
    unmount();
    render(<TicketDetails ticket={ticket()} pendingApproval={null} />);
    expect(screen.queryByTestId('ticket-pending-approval')).toBeNull();
  });
});

describe('TicketDetails — SLA status', () => {
  it.each([
    ['breached', 'Later than planned'],
    ['on_track', 'On time'],
  ] as const)('renders %s with honest copy', (status, copy) => {
    render(<TicketDetails ticket={ticket({
      sla: {
        firstResponseMinutes: null,
        resolutionMinutes: null,
        responseTargetMinutes: null,
        resolutionTargetMinutes: null,
        status,
      },
    })} />);

    expect(screen.getByTestId('portal-ticket-sla-badge').textContent).toContain(copy);
  });
});

describe('TicketDetails — no target', () => {
  it('shows nothing when the request has no target', () => {
    render(<TicketDetails ticket={ticket()} />);
    expect(screen.queryByTestId('portal-ticket-sla-badge')).toBeNull();
    expect(document.body.textContent).not.toMatch(/SLA/);
  });
});

describe('TicketDetails — after the customer answered', () => {
  const WAITING = /need something from you/i;
  const GOT_IT = 'Your last message reached your IT team. If they asked you for something another way, answer here.';
  const at = (day: number) => `2026-08-0${day}T00:00:00Z`;
  const question = { id: 'q', authorName: 'Tech', authorType: 'user', authorRole: 'technician' as const, content: 'Which printer?', createdAt: at(2) };
  const answer = { id: 'a', authorName: 'Maya', authorType: 'portal', authorRole: 'requester' as const, content: 'The big one', createdAt: at(3) };
  const activity = () => screen.getByTestId('ticket-activity-status').textContent ?? '';

  it('still asks for a reply while the IT team wrote last', () => {
    render(<TicketDetails ticket={ticket({ status: 'pending', comments: [question] })} />);
    expect(activity()).toMatch(WAITING);
    expect(screen.getByText('Awaiting your reply')).toBeTruthy();
  });

  it('says the reply arrived, also after a reload', () => {
    render(<TicketDetails ticket={ticket({ status: 'pending', comments: [answer, question] })} />);
    expect(activity()).toBe(GOT_IT);
    expect(screen.queryByText('Awaiting your reply')).toBeNull();
    expect(screen.getByText('You replied')).toBeTruthy();
  });

  it.each([
    ['an emailed reply', { authorType: 'email', senderPortalUserId: 'p1' }],
    ["a colleague's reply", { authorRole: 'participant' as const }],
  ])('counts %s', (_name, over) => {
    render(<TicketDetails ticket={ticket({ status: 'pending', comments: [{ ...answer, authorRole: null, ...over }, question] })} />);
    expect(activity()).toBe(GOT_IT);
  });

  it('asks again when the IT team or its assistant wrote after the customer', () => {
    for (const isAiReply of [false, true]) {
      const { unmount } = render(<TicketDetails ticket={ticket({ status: 'pending', comments: [{ ...question, id: 'q2', createdAt: at(4), isAiReply }, answer, question] })} />);
      expect(activity()).toMatch(WAITING);
      unmount();
    }
  });

  it('does not take an automatic line for a reply from either side', () => {
    // An approval decision is stored as a public line under the customer's name.
    const line = { ...answer, id: 's', authorRole: 'system' as const, content: 'Customer approval granted', createdAt: at(5) };
    const { unmount } = render(<TicketDetails ticket={ticket({ status: 'pending', comments: [line, question] })} />);
    expect(activity()).toMatch(WAITING);
    unmount();
    render(<TicketDetails ticket={ticket({ status: 'pending', comments: [{ ...line, authorType: 'system' }, answer, question] })} />);
    expect(activity()).toBe(GOT_IT);
  });

  it('leaves the words of every other status alone', () => {
    render(<TicketDetails ticket={ticket({ status: 'on_hold', comments: [answer] })} />);
    expect(activity()).toMatch(/on hold/);
  });

  const send = (text: string) => {
    fireEvent.change(screen.getByTestId('ticket-reply-input'), { target: { value: text } });
    fireEvent.click(screen.getByTestId('ticket-reply-submit'));
  };

  it('confirms a sent reply where everyone can see it, and drops the old texts', async () => {
    addTicketComment.mockResolvedValue({ data: answer });
    render(<TicketDetails ticket={ticket({ status: 'pending', comments: [question] })} />);
    const confirmation = screen.getByTestId('ticket-reply-confirmation');
    expect(confirmation.getAttribute('role')).toBe('status');
    expect(confirmation.textContent).toBe('');
    send('The big one');
    await waitFor(() => expect(confirmation.textContent).toContain('Your reply was sent.'));
    expect(confirmation.className).not.toContain('sr-only');
    expect(activity()).toBe(GOT_IT);
    expect(screen.queryByText('Awaiting your reply')).toBeNull();
  });

  it('takes the confirmation back when a second reply fails', async () => {
    addTicketComment.mockResolvedValueOnce({ data: answer }).mockResolvedValueOnce({ error: 'Not sent' });
    render(<TicketDetails ticket={ticket({ status: 'pending', comments: [question] })} />);
    send('one');
    await waitFor(() => expect(screen.getByTestId('ticket-reply-confirmation').textContent).toContain('sent'));
    send('two');
    await screen.findByText('Not sent');
    expect(screen.getByTestId('ticket-reply-confirmation').textContent).toBe('');
  });
});

describe('TicketDetails — reply composer', () => {
  it('renders replies oldest-first even though the API returns newest-first', () => {
    render(<TicketDetails ticket={ticket()} />);
    const items = screen.getAllByTestId('ticket-comment').map((li) => li.textContent ?? '');
    expect(items[0]).toContain('first');
    expect(items[1]).toContain('second');
  });

  it('does not submit whitespace-only content', () => {
    render(<TicketDetails ticket={ticket()} />);
    fireEvent.change(screen.getByTestId('ticket-reply-input'), { target: { value: '   ' } });
    expect((screen.getByTestId('ticket-reply-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(addTicketComment).not.toHaveBeenCalled();
  });

  it('posts the trimmed reply, appends it to the thread and clears the box', async () => {
    addTicketComment.mockResolvedValue({
      data: { id: 'c3', authorName: 'Nadia', authorType: 'portal', content: 'hi', createdAt: '2026-08-03T00:00:00Z' },
    });
    render(<TicketDetails ticket={ticket()} />);
    const input = screen.getByTestId('ticket-reply-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '  hi  ' } });
    fireEvent.click(screen.getByTestId('ticket-reply-submit'));
    await waitFor(() => expect(addTicketComment).toHaveBeenCalledWith('t1', 'hi'));
    await waitFor(() => expect(screen.getAllByTestId('ticket-comment')).toHaveLength(3));
    expect(input.value).toBe('');
  });

  it('shows the API error and keeps the draft when the post fails', async () => {
    addTicketComment.mockResolvedValue({ error: 'Tickets are disabled for this organization' });
    render(<TicketDetails ticket={ticket()} />);
    const input = screen.getByTestId('ticket-reply-input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'hi' } });
    fireEvent.click(screen.getByTestId('ticket-reply-submit'));
    expect((await screen.findByRole('alert')).textContent).toContain('Tickets are disabled');
    expect(input.value).toBe('hi');
    expect(screen.getAllByTestId('ticket-comment')).toHaveLength(2);
  });
});

describe('TicketDetails — who wrote it', () => {
  it("labels the IT team's replies and leaves the customer's own unlabelled", () => {
    render(<TicketDetails ticket={ticket()} />);
    const items = screen.getAllByTestId('ticket-comment');
    const byAuthor = Object.fromEntries(items.map((li) => [li.textContent?.includes('Maya') ? 'portal' : 'team', li.textContent ?? '']));
    expect(byAuthor.team).toContain('Your IT team');
    expect(byAuthor.portal).not.toContain('Your IT team');
  });

  it("shows an Assist comment as the requester's", () => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'assist', authorName: 'Maya', authorType: 'assist', content: 'From this computer',
        createdAt: '2026-08-03T00:00:00Z',
      }],
    })} />);
    const comment = screen.getByTestId('ticket-comment');
    expect(comment.textContent).toContain('Maya');
    expect(comment.textContent).not.toContain('Your IT team');
  });

  it('labels an email-authored reply from a resolved portal sender as customer email', () => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'c-email',
        authorName: 'Maya',
        authorType: 'email',
        senderPortalUserId: 'pu-maya',
        content: 'Reply sent by email',
        createdAt: '2026-08-03T00:00:00Z',
      }],
    })} />);

    const item = screen.getByTestId('ticket-comment').textContent ?? '';
    expect(item).toContain('Customer email');
    expect(item).not.toContain('Your IT team');
  });

  /**
   * The other direction. A technician's own reply linked through the Outlook
   * add-in is inserted by insertEmailAuthoredComment (emailComments.ts), which
   * hardcodes author_type 'email' and leaves portal_user_id null. Keying the
   * badge on author_type alone showed the customer their IT team's reply as
   * "Customer email" — the inverse of the impersonation this label exists to
   * stop.
   */
  it('labels an add-in linked technician reply (author_type email, no sender) as the IT team', () => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'c-addin',
        authorName: 'Tech',
        authorType: 'email',
        senderPortalUserId: null,
        content: 'Linked from Outlook',
        createdAt: '2026-08-03T00:00:00Z',
      }],
    })} />);

    const item = screen.getByTestId('ticket-comment').textContent ?? '';
    expect(item).toContain('Your IT team');
    expect(item).not.toContain('Customer email');
  });

  // A portal-authored reply carries portal_user_id too; the customer's own
  // reply must stay unlabelled rather than picking up the email badge.
  it('leaves a portal reply unlabelled even though it carries a portal sender id', () => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'c-portal',
        authorName: 'Maya',
        authorType: 'portal',
        senderPortalUserId: 'pu-maya',
        content: 'Typed in the portal',
        createdAt: '2026-08-03T00:00:00Z',
      }],
    })} />);

    const item = screen.getByTestId('ticket-comment').textContent ?? '';
    expect(item).not.toContain('Customer email');
    expect(item).not.toContain('Your IT team');
  });

  // #8313: a customer's reply imported from another helpdesk is stored with
  // author_type 'email' and no portal login; original_author_kind is the only
  // thing that says the customer wrote it.
  it("labels an imported requester reply as the customer's, not the IT team's", () => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'c-imported-requester',
        authorName: 'Maya',
        authorType: 'email',
        senderPortalUserId: null,
        originalAuthorKind: 'requester',
        content: 'Written in the old helpdesk',
        createdAt: '2021-03-04T00:00:00Z',
      }],
    })} />);

    const item = screen.getByTestId('ticket-comment').textContent ?? '';
    expect(screen.getByTestId('ticket-comment-imported-customer').textContent).toBe('Customer');
    expect(item).not.toContain('Your IT team');
  });

  it('keeps labelling an imported staff reply as the IT team', () => {
    render(<TicketDetails ticket={ticket({
      comments: [{
        id: 'c-imported-staff',
        authorName: 'Former Tech',
        authorType: 'internal',
        senderPortalUserId: null,
        originalAuthorKind: 'staff',
        content: 'Answered in the old helpdesk',
        createdAt: '2021-03-04T00:00:00Z',
      }],
    })} />);

    const item = screen.getByTestId('ticket-comment').textContent ?? '';
    expect(item).toContain('Your IT team');
    expect(screen.queryByTestId('ticket-comment-imported-customer')).toBeNull();
  });
});

describe('TicketDetails — AI replies', () => {
  const aiTicket = () => ticket({
    comments: [{
      id: 'c-ai', authorName: 'Breeze', authorType: 'ai_agent', isAiReply: true,
      content: 'Try restarting the spooler.', createdAt: '2026-08-02T00:00:00Z',
    }],
  });

  it('portal labels an AI reply and drops "Your IT team"', () => {
    render(<TicketDetails ticket={aiTicket()} />);
    const item = screen.getByTestId('ticket-comment').textContent ?? '';
    expect(item).toContain('AI assistant');
    expect(screen.getByTestId('ticket-comment-ai-badge').textContent).toBe('Replies reach your IT team');
    expect(item).not.toContain('Your IT team');
  });

  it('a technician comment keeps "Your IT team"', () => {
    render(<TicketDetails ticket={ticket({
      comments: [{ id: 'c-t', authorName: 'Tech', authorType: 'user', isAiReply: false, content: 'On it', createdAt: '2026-08-02T00:00:00Z' }],
    })} />);
    expect(screen.getByTestId('ticket-comment').textContent).toContain('Your IT team');
    expect(screen.queryByTestId('ticket-comment-ai-badge')).toBeNull();
  });
});

describe('ReplyComposer — draft survives a dead session', () => {
  it('restores a stashed draft for this ticket and clears it once posted', async () => {
    sessionStorage.setItem('portal:reply-draft:t1', 'half-written reply');
    addTicketComment.mockResolvedValue({
      data: { id: 'c9', authorName: 'Maya', authorType: 'portal', content: 'half-written reply', createdAt: '2026-08-04T00:00:00Z' },
    });
    render(<TicketDetails ticket={ticket({ id: 't1' })} />);
    const input = screen.getByTestId('ticket-reply-input') as HTMLTextAreaElement;
    await waitFor(() => expect(input.value).toBe('half-written reply'));

    fireEvent.click(screen.getByTestId('ticket-reply-submit'));
    await waitFor(() => expect(addTicketComment).toHaveBeenCalledWith('t1', 'half-written reply'));
    await waitFor(() => expect(sessionStorage.getItem('portal:reply-draft:t1')).toBeNull());
  });

  it('stashes what is typed so the 401 redirect cannot lose it', () => {
    render(<TicketDetails ticket={ticket({ id: 't2' })} />);
    fireEvent.change(screen.getByTestId('ticket-reply-input'), { target: { value: 'typing…' } });
    expect(sessionStorage.getItem('portal:reply-draft:t2')).toBe('typing…');
  });
});

// ---------------------------------------------------------------------------
// W08 #3902 — render-only attachments on public comments.
// ---------------------------------------------------------------------------
describe('TicketDetails — comment attachments (W08 #3902)', () => {
  const withAttachments = () =>
    ticket({
      comments: [
        {
          id: 'c1', authorName: 'Tech', authorType: 'user', content: 'here you go',
          createdAt: '2026-08-02T00:00:00Z',
          attachments: [
            { id: 'a1', commentId: 'c1', contentType: 'image/png', byteSize: 1234, originalFilename: 'printer.png', createdAt: '2026-08-02T00:00:00Z' },
            { id: 'a2', commentId: 'c1', contentType: 'application/pdf', byteSize: 4096, originalFilename: 'report.pdf', createdAt: '2026-08-02T00:00:00Z' },
          ],
        },
      ],
    });

  it('renders an image thumbnail pointing at the same-origin portal content path', () => {
    render(<TicketDetails ticket={withAttachments()} />);
    const img = screen.getByTestId('ticket-attachment-image-a1') as HTMLImageElement;
    // Never the SSR-internal API host — that leaks into customer HTML.
    expect(img.getAttribute('src')).toBe('/api/v1/portal/tickets/t1/attachments/a1/content');
    expect(img.getAttribute('alt')).toBe('printer.png');
  });

  it('renders a non-image attachment as a download link, not an <img>', () => {
    render(<TicketDetails ticket={withAttachments()} />);
    const link = screen.getByTestId('ticket-attachment-file-a2');
    expect(link.getAttribute('href')).toBe('/api/v1/portal/tickets/t1/attachments/a2/content');
    expect(link.textContent).toContain('report.pdf');
    expect(screen.queryByTestId('ticket-attachment-image-a2')).toBeNull();
  });

  it('renders nothing extra for a comment with no attachments', () => {
    render(<TicketDetails ticket={ticket()} />);
    expect(screen.queryByTestId('ticket-attachment-list')).toBeNull();
  });
});

describe('TicketDetails — column sits against the sheet edge', () => {
  it('keeps a reading measure but does not centre itself inside the sheet', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('src/components/portal/TicketDetails.tsx', 'utf8');
    expect(src).toMatch(/max-w-3xl/);
    expect(src).not.toMatch(/mx-auto max-w-3xl|max-w-3xl mx-auto/);
  });
});

describe('TicketDetails — ticket type (#8596)', () => {
  it('shows the type label in the header', () => {
    render(<TicketDetails ticket={ticket({ ticketType: 'service_request' })} />);
    expect(screen.getByTestId('portal-ticket-type').textContent).toBe('A question or request');
  });

  it('renders no type label when the API omits ticketType', () => {
    render(<TicketDetails ticket={ticket({ ticketType: undefined })} />);
    expect(screen.queryByTestId('portal-ticket-type')).toBeNull();
  });

  it('does not render an unknown type value raw at the customer', () => {
    render(<TicketDetails ticket={ticket({ ticketType: 'mystery' as never })} />);
    expect(screen.queryByTestId('portal-ticket-type')).toBeNull();
  });
});

describe('TicketDetails — merged request (#8972)', () => {
  const merged = (over: Partial<PortalMergedTicket> = {}): PortalMergedTicket => ({
    merged: true,
    mergedInto: { id: 'surv-1', ticketNumber: 'HD0XTUGGVV' },
    mergedAt: '2026-10-20T12:00:00.000Z',
    survivorDeleted: false,
    ...over,
  });

  it('shows the banner with a link to the ticket it was merged into', () => {
    render(<TicketDetails ticket={merged()} />);
    const banner = screen.getByTestId('portal-ticket-merged-banner');
    // #10072: the survivor is named the way the tickets list and header name
    // it (`#<ticketNumber>`, the number the API sends: the T-number since #12865).
    expect(banner.textContent).toContain('This request was merged into #HD0XTUGGVV.');
    const link = screen.getByTestId('portal-ticket-merged-link');
    expect(link.textContent).toBe('Open #HD0XTUGGVV');
    expect(link.getAttribute('href')).toMatch(/\/tickets\/surv-1$/);
    // A tombstone takes no replies and has no status of its own to report.
    expect(screen.queryByTestId('ticket-reply-form')).toBeNull();
    expect(screen.queryByTestId('ticket-activity-status')).toBeNull();
    expect(screen.queryByText('Ticket not found')).toBeNull();
  });

  it('says the target was removed, with no link, when the survivor was deleted (Review Focus #5)', () => {
    render(<TicketDetails ticket={merged({ mergedInto: null, survivorDeleted: true })} />);
    expect(screen.getByTestId('portal-ticket-merged-banner').textContent).toContain(
      'This request was merged into a ticket that has since been removed.',
    );
    expect(screen.queryByTestId('portal-ticket-merged-link')).toBeNull();
    expect(screen.queryByTestId('ticket-reply-form')).toBeNull();
  });

  it('never renders a staff internalNumber from an older API, and still links by id', () => {
    const legacy = { id: 'surv-1', internalNumber: 'T-2026-0002' } as unknown as PortalMergedTicket['mergedInto'];
    render(<TicketDetails ticket={merged({ mergedInto: legacy })} />);
    const banner = screen.getByTestId('portal-ticket-merged-banner');
    expect(banner.textContent).toContain('This request was merged into another request.');
    expect(banner.textContent).not.toContain('T-2026-0002');
    const link = screen.getByTestId('portal-ticket-merged-link');
    expect(link.textContent).toBe('Open the request');
    expect(link.getAttribute('href')).toMatch(/\/tickets\/surv-1$/);
  });

  it('names no target and links nowhere when the survivor is not readable', () => {
    render(<TicketDetails ticket={merged({ mergedInto: null })} />);
    expect(screen.getByTestId('portal-ticket-merged-banner').textContent).toContain('This request was merged into another request.');
    expect(screen.queryByTestId('portal-ticket-merged-link')).toBeNull();
  });

  it('renders on the server without touching ticket fields a tombstone does not have', () => {
    expect(() => renderToString(<TicketDetails ticket={merged()} />)).not.toThrow();
  });
});
