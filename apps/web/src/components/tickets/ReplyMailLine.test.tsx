import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (original) => ({
  ...(await original<typeof import('@/stores/auth')>()),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { resetEmailConfiguredCache } from '@/lib/useEmailConfigured';
import TicketComposer from './TicketComposer';
import { resetReplyMailCache } from './ReplyMailLine';

const NOTICE = 'Pat gets a notice by email. It does not contain your text.';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function server(emailConfigured: boolean | 'fails', inbound: { connectedMailboxCount?: number; connectedM365MailboxCount?: number; fullMessageReply?: boolean } | 'refused') {
  fetchWithAuth.mockImplementation(async (url: string) => {
    if (url === '/partner/me') return emailConfigured === 'fails' ? json({}, 500) : json({ emailConfigured });
    if (url === '/ticket-config') return inbound === 'refused' ? json({ error: 'no' }, 403) : json({ data: { inbound: { enabled: true, ...inbound } } });
    return json({});
  });
}
const open = (props: Partial<React.ComponentProps<typeof TicketComposer>> = {}) =>
  render(<TicketComposer draftKey="t" requesterName="Pat" requesterEmail="pat@example.com" replyChannel="email" onSend={vi.fn()} {...props} />);
const line = () => screen.getByTestId('ticket-composer-recipient');

beforeEach(() => {
  fetchWithAuth.mockReset();
  resetEmailConfiguredCache();
  resetReplyMailCache();
});

describe('how the customer is told about a reply', () => {
  it.each([
    ['the usual case', true, { connectedMailboxCount: 0 }, NOTICE],
    ['what is set up cannot be read', 'fails', 'refused', NOTICE],
    ['no provider and no mailbox', false, { connectedMailboxCount: 0 }, 'Nothing is sent: no mail provider is set up.'],
    ['no provider, but a mailbox', false, { connectedMailboxCount: 1 }, 'No mail provider is set up: Pat gets a notice only if a Microsoft 365 mailbox is connected. It does not contain your text.'],
    ['no provider, mailboxes not known', false, 'refused', 'No mail provider is set up: Pat gets a notice only if a Microsoft 365 mailbox is connected. It does not contain your text.'],
    ['the whole text goes by email', true, { connectedMailboxCount: 0, fullMessageReply: true }, 'Pat gets your text by email.'],
    ['the whole text, but a mailbox of a kind not known may send a notice only', true, { connectedMailboxCount: 1, fullMessageReply: true }, 'Pat gets an email about your reply.'],
    // A server that says the kind (connectedM365MailboxCount).
    ['no provider and only a Google mailbox', false, { connectedMailboxCount: 1, connectedM365MailboxCount: 0 }, 'Nothing is sent: no mail provider is set up.'],
    ['no provider, but a Microsoft 365 mailbox', false, { connectedMailboxCount: 1, connectedM365MailboxCount: 1 }, NOTICE],
    ['the whole text, with a Google mailbox', true, { connectedMailboxCount: 1, connectedM365MailboxCount: 0, fullMessageReply: true }, 'Pat gets your text by email.'],
    ['the whole text, but a Microsoft 365 mailbox sends a notice only', true, { connectedMailboxCount: 2, connectedM365MailboxCount: 1, fullMessageReply: true }, NOTICE],
  ] as const)('%s', async (_name, configured, inbound, words) => {
    server(configured, inbound);
    open();
    await waitFor(() => expect(line().textContent).toBe(words));
    await act(async () => {});
    expect(line().textContent).toBe(words);
    expect(line()).toHaveAttribute('title', 'pat@example.com');
    expect(line().className).not.toContain('truncate');
  });

  it('a person with a portal login reads it there', async () => {
    server(true, {});
    open({ requesterHasPortalLogin: true });
    await act(async () => {});
    expect(line().textContent).toBe(`${NOTICE} Pat can read your text in the portal.`);
  });

  it('asks only where an email is the way, and once for several tickets', async () => {
    server(true, {});
    const first = open({ replyChannel: 'assist' });
    await act(async () => {});
    expect(fetchWithAuth).not.toHaveBeenCalled();
    first.unmount();
    open().unmount();
    open({ draftKey: 'other' });
    await act(async () => {});
    expect(fetchWithAuth.mock.calls.map(([url]) => url).sort()).toEqual(['/partner/me', '/ticket-config']);
  });

  it.each([[500, 2], [403, 1]])('a read that failed with %s is sent %s time(s) for two tickets', async (status, times) => {
    fetchWithAuth.mockImplementation(async (url: string) => (url === '/partner/me' ? json({ emailConfigured: true }) : json({}, status)));
    const first = open();
    await act(async () => {});
    first.unmount();
    open({ draftKey: 'other' });
    await act(async () => {});
    expect(fetchWithAuth.mock.calls.filter(([url]) => url === '/ticket-config')).toHaveLength(times);
  });
});
