import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import TicketAssistConversation from './TicketAssistConversation';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchMock(...a),
}));

const res = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const MESSAGES = [
  { role: 'user', text: 'My printer is offline', createdAt: '2026-12-07T10:00:01.000Z' },
  { role: 'assistant', text: 'Let us check the queue.', createdAt: '2026-12-07T10:00:02.000Z' },
];

function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="opener" onClick={() => setOpen(true)}>open</button>
      <TicketAssistConversation ticketId="tk-1" open={open} onClose={() => setOpen(false)} />
    </>
  );
}

const openDrawer = () => {
  render(<Harness />);
  const opener = screen.getByTestId('opener');
  opener.focus();
  fireEvent.click(opener);
  return opener;
};

describe('TicketAssistConversation', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('fetches nothing while closed', () => {
    render(<TicketAssistConversation ticketId="tk-1" open={false} onClose={vi.fn()} />);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('ticket-assist-conversation')).toBeNull();
  });

  it('the drawer renders messages as plain text, labelled by role, with the provenance line', async () => {
    const markup = '<b>bold</b> **not markdown** [link](https://evil.example) https://evil.example';
    fetchMock.mockResolvedValue(res({
      messages: [...MESSAGES, { role: 'assistant', text: markup, createdAt: '2026-12-07T10:00:03.000Z' }],
      truncated: false,
    }));
    openDrawer();

    const items = await screen.findAllByTestId('ticket-assist-conversation-message');
    expect(fetchMock).toHaveBeenCalledWith('/tickets/tk-1/assist-conversation');
    expect(items).toHaveLength(3);
    expect(screen.getByTestId('ticket-assist-conversation-provenance'))
      .toHaveTextContent('Written by the end user and the assistant on the device.');
    expect(screen.getByTestId('ticket-assist-conversation-scope'))
      .toHaveTextContent('Shows the conversation up to when the request was sent.');

    expect(items[0]).toHaveTextContent('End user');
    expect(items[0]).toHaveTextContent('My printer is offline');
    expect(items[1]).toHaveTextContent('Assistant');

    const last = items[2]!.querySelector('[data-testid="ticket-assist-conversation-text"]') as HTMLElement;
    expect(last.textContent).toBe(markup);
    expect(last.querySelector('b, a, strong')).toBeNull();
    expect(screen.getByTestId('ticket-assist-conversation').querySelector('a')).toBeNull();
    expect(last.getAttribute('dir')).toBe('auto');
    expect(last.className).toContain('whitespace-pre-wrap');
    expect(last.className).toContain('[overflow-wrap:anywhere]');
    // The time goes through the shared formatter into a <time> element.
    expect(items[0]!.querySelector('time')?.getAttribute('dateTime')).toBe('2026-12-07T10:00:01.000Z');
  });

  it('shows loading, then the truncated note alone when older messages were left out', async () => {
    let resolve!: (r: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((r) => { resolve = r; }));
    openDrawer();
    expect(screen.getByTestId('ticket-assist-conversation-loading')).toHaveTextContent('Loading the conversation');
    await act(async () => { resolve(res({ messages: MESSAGES, truncated: true, shortened: false })); });
    expect(await screen.findByTestId('ticket-assist-conversation-truncated')).toHaveTextContent('Showing the most recent messages.');
    expect(screen.queryByTestId('ticket-assist-conversation-shortened')).toBeNull();
    expect(screen.queryByTestId('ticket-assist-conversation-loading')).toBeNull();
  });

  it('says long messages are shortened when one was cut, without claiming older ones were left out', async () => {
    fetchMock.mockResolvedValue(res({ messages: MESSAGES, truncated: false, shortened: true }));
    openDrawer();
    expect(await screen.findByTestId('ticket-assist-conversation-shortened')).toHaveTextContent('Long messages are shortened.');
    expect(screen.queryByTestId('ticket-assist-conversation-truncated')).toBeNull();
  });

  it('shows the empty state for a conversation with no messages, and no truncated note', async () => {
    fetchMock.mockResolvedValue(res({ messages: [], truncated: false }));
    openDrawer();
    expect(await screen.findByTestId('ticket-assist-conversation-empty')).toHaveTextContent('This conversation has no messages.');
    expect(screen.queryByTestId('ticket-assist-conversation-truncated')).toBeNull();
  });

  it('a 404 says the conversation is not available, with no retry', async () => {
    fetchMock.mockResolvedValue(res({ error: 'Conversation not found', code: 'NOT_FOUND' }, 404));
    openDrawer();
    expect(await screen.findByTestId('ticket-assist-conversation-unavailable')).toHaveTextContent('This conversation is not available.');
    expect(screen.queryByTestId('ticket-assist-conversation-retry')).toBeNull();
  });

  it('another failure offers a retry that loads again', async () => {
    fetchMock.mockResolvedValueOnce(res({ error: 'boom' }, 500));
    fetchMock.mockResolvedValueOnce(res({ messages: MESSAGES, truncated: false }));
    openDrawer();
    expect(await screen.findByTestId('ticket-assist-conversation-error')).toHaveTextContent('The conversation could not be loaded.');
    fireEvent.click(screen.getByTestId('ticket-assist-conversation-retry'));
    expect(await screen.findAllByTestId('ticket-assist-conversation-message')).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a network error is shown as the retryable error', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    openDrawer();
    expect(await screen.findByTestId('ticket-assist-conversation-error')).toBeTruthy();
  });

  it('focus moves into the drawer and returns to the link on close', async () => {
    fetchMock.mockResolvedValue(res({ messages: MESSAGES, truncated: false }));
    const opener = openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    await waitFor(() => expect(screen.getByTestId('ticket-assist-conversation').contains(document.activeElement)).toBe(true));
    fireEvent.click(screen.getByTestId('ticket-assist-conversation-close'));
    await waitFor(() => expect(document.activeElement).toBe(opener));
    expect(screen.queryByTestId('ticket-assist-conversation')).toBeNull();
  });
});
