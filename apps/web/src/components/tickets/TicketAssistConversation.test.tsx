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

const OTHER = [
  { role: 'user', text: 'Earlier printer trouble', createdAt: '2026-12-06T08:00:01.000Z' },
];
const RELATED = [
  { requestId: 'rq-2', ticketId: 'tk-3', ticketNumber: 'T-2026-0042', startedAt: '2026-12-06T09:00:00.000Z' },
  { requestId: 'rq-1', ticketId: 'tk-2', ticketNumber: null, startedAt: '2026-12-05T08:00:00.000Z' },
];

/** Route the mock by URL so the order of calls does not matter. */
function routeFetch(routes: Record<string, () => Promise<Response> | Response>) {
  fetchMock.mockImplementation((url: string) => {
    const m = /^\/tickets\/([^/]+)\/assist-conversation$/.exec(url);
    const handler = m ? routes[m[1]!] : undefined;
    if (!handler) return Promise.reject(new Error(`unexpected ${url}`));
    return Promise.resolve(handler());
  });
}

/**
 * Holds animation frames until the test flushes them, so focus tests decide
 * exactly when the Drawer's open-time focus step runs instead of racing it.
 */
function holdFrames() {
  const queue = new Map<number, FrameRequestCallback>();
  let next = 1;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { queue.set(next, cb); return next++; });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => { queue.delete(id); });
  return {
    flush: () => act(() => {
      const cbs = [...queue.values()];
      queue.clear();
      cbs.forEach((cb) => cb(performance.now()));
    }),
  };
}

describe('TicketAssistConversation: source and related conversations (#13496)', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.restoreAllMocks();
  });

  it('without source or related (today\'s API) renders exactly as before', async () => {
    fetchMock.mockResolvedValue(res({ messages: MESSAGES, truncated: false, shortened: false }));
    openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    expect(screen.queryByTestId('ticket-assist-conversation-source')).toBeNull();
    expect(screen.queryByTestId('ticket-assist-conversation-related')).toBeNull();
    expect(screen.queryByTestId('ticket-assist-conversation-back')).toBeNull();
    expect(screen.getByTestId('ticket-assist-conversation').querySelector('a')).toBeNull();
  });

  it('null source and an empty related list also render as before', async () => {
    fetchMock.mockResolvedValue(res({ messages: MESSAGES, truncated: false, source: null, related: [] }));
    openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    expect(screen.queryByTestId('ticket-assist-conversation-source')).toBeNull();
    expect(screen.queryByTestId('ticket-assist-conversation-related')).toBeNull();
  });

  it('a source with a number reads "From ticket N" and links to that ticket', async () => {
    fetchMock.mockResolvedValue(res({
      messages: MESSAGES, truncated: false, source: { ticketId: 'tk-9', ticketNumber: 'T-2026-0041' }, related: [],
    }));
    openDrawer();
    const line = await screen.findByTestId('ticket-assist-conversation-source');
    expect(line).toHaveTextContent('From ticket T-2026-0041');
    const link = line.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/tickets/tk-9');
    expect(link).toHaveTextContent('T-2026-0041');
  });

  it('a source without a number reads "From an earlier ticket", with no link', async () => {
    fetchMock.mockResolvedValue(res({
      messages: MESSAGES, truncated: false, source: { ticketId: 'tk-9', ticketNumber: null }, related: [],
    }));
    openDrawer();
    const line = await screen.findByTestId('ticket-assist-conversation-source');
    expect(line).toHaveTextContent('From an earlier ticket');
    expect(line.querySelector('a')).toBeNull();
  });

  it('lists related conversations in the order given, as buttons in a list, under the heading', async () => {
    fetchMock.mockResolvedValue(res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }));
    openDrawer();
    const section = await screen.findByTestId('ticket-assist-conversation-related');
    expect(section).toHaveTextContent('Other conversations on this request');
    const rows = screen.getAllByTestId('ticket-assist-conversation-related-row');
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.tagName === 'BUTTON' && r.closest('li') && r.closest('ul'))).toBe(true);
    expect(rows[0]).toHaveTextContent(/^Ticket T-2026-0042 · .+/);
    expect(rows[1]).toHaveTextContent(/^An earlier ticket · .+/);
    expect(rows.some((r) => r.hasAttribute('aria-current'))).toBe(false);
  });

  it('selecting a row loads that ticket\'s conversation, marks it current, focuses the heading and announces once', async () => {
    routeFetch({
      'tk-1': () => res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }),
      'tk-3': () => res({ messages: OTHER, truncated: false, source: null, related: [] }),
    });
    const frames = holdFrames();
    openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    // The drawer's open-time focus lands first, as for a person.
    await frames.flush();
    expect(document.activeElement).toBe(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]);
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]!);

    await waitFor(() => expect(screen.getByText('Earlier printer trouble')).toBeTruthy());
    expect(fetchMock).toHaveBeenLastCalledWith('/tickets/tk-3/assist-conversation');
    expect(screen.queryByText('My printer is offline')).toBeNull();
    const rows = screen.getAllByTestId('ticket-assist-conversation-related-row');
    expect(rows[0]!.getAttribute('aria-current')).toBe('true');
    expect(rows[1]!.hasAttribute('aria-current')).toBe(false);
    const heading = screen.getByRole('heading', { level: 2 });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByTestId('ticket-assist-conversation-announce')).toHaveTextContent('Showing the conversation on ticket T-2026-0042.');
  });

  it('back returns to this ticket\'s conversation', async () => {
    routeFetch({
      'tk-1': () => res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }),
      'tk-2': () => res({ messages: OTHER, truncated: false, source: null, related: [] }),
    });
    const frames = holdFrames();
    openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    await frames.flush();
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[1]!);
    await waitFor(() => expect(screen.getByText('Earlier printer trouble')).toBeTruthy());
    expect(screen.getByTestId('ticket-assist-conversation-announce')).toHaveTextContent('Showing the conversation on an earlier ticket.');

    const back = screen.getByTestId('ticket-assist-conversation-back');
    expect(back).toHaveTextContent('Back to this ticket\'s conversation');
    fireEvent.click(back);
    await waitFor(() => expect(screen.getByText('My printer is offline')).toBeTruthy());
    expect(fetchMock).toHaveBeenLastCalledWith('/tickets/tk-1/assist-conversation');
    expect(screen.queryByTestId('ticket-assist-conversation-back')).toBeNull();
    expect(screen.getAllByTestId('ticket-assist-conversation-related-row').some((r) => r.hasAttribute('aria-current'))).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 2 }));
    expect(screen.getByTestId('ticket-assist-conversation-announce')).toHaveTextContent('Showing this ticket\'s conversation.');
  });

  it('a switch made before the drawer\'s first frame keeps focus on the heading when that frame lands', async () => {
    routeFetch({
      'tk-1': () => res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }),
      'tk-3': () => res({ messages: OTHER, truncated: false, source: null, related: [] }),
    });
    const frames = holdFrames();
    openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]!);
    await waitFor(() => expect(screen.getByText('Earlier printer trouble')).toBeTruthy());
    const heading = screen.getByRole('heading', { level: 2 });
    expect(document.activeElement).toBe(heading);

    await frames.flush();
    expect(document.activeElement).toBe(heading);

    fireEvent.click(screen.getByTestId('ticket-assist-conversation-back'));
    await frames.flush();
    expect(document.activeElement).toBe(heading);
  });

  it('a failed fetch of a related conversation shows the error state and keeps the list', async () => {
    routeFetch({
      'tk-1': () => res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }),
      'tk-3': () => res({ error: 'boom' }, 500),
    });
    openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]!);
    expect(await screen.findByTestId('ticket-assist-conversation-error')).toHaveTextContent('The conversation could not be loaded.');
    expect(screen.getAllByTestId('ticket-assist-conversation-related-row')).toHaveLength(2);
    expect(screen.getByTestId('ticket-assist-conversation-back')).toBeTruthy();
  });

  it('switching to another ticket while a related fetch is in flight discards the answer', async () => {
    let resolveOld!: (r: Response) => void;
    routeFetch({
      'tk-1': () => res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }),
      'tk-3': () => new Promise<Response>((r) => { resolveOld = r; }),
      'tk-5': () => res({ messages: [{ role: 'user', text: 'Brand new ticket', createdAt: '2026-12-07T11:00:00.000Z' }], truncated: false }),
    });
    const { rerender } = render(<TicketAssistConversation ticketId="tk-1" open onClose={vi.fn()} />);
    await screen.findAllByTestId('ticket-assist-conversation-message');
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]!);
    expect(screen.getByTestId('ticket-assist-conversation-loading')).toBeTruthy();

    rerender(<TicketAssistConversation ticketId="tk-5" open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Brand new ticket')).toBeTruthy());
    await act(async () => { resolveOld(res({ messages: OTHER, truncated: false })); });

    expect(screen.queryByText('Earlier printer trouble')).toBeNull();
    expect(screen.getByText('Brand new ticket')).toBeTruthy();
    expect(screen.queryByTestId('ticket-assist-conversation-related')).toBeNull();
    expect(screen.queryByTestId('ticket-assist-conversation-back')).toBeNull();
  });

  it('closing clears the list: a reopened drawer shows no old list while loading or under an error', async () => {
    let resolveReopen!: (r: Response) => void;
    fetchMock.mockResolvedValueOnce(res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }));
    fetchMock.mockReturnValueOnce(new Promise<Response>((r) => { resolveReopen = r; }));
    openDrawer();
    await screen.findByTestId('ticket-assist-conversation-related');
    fireEvent.click(screen.getByTestId('ticket-assist-conversation-close'));
    fireEvent.click(screen.getByTestId('opener'));
    expect(screen.getByTestId('ticket-assist-conversation-loading')).toBeTruthy();
    expect(screen.queryByTestId('ticket-assist-conversation-related')).toBeNull();
    await act(async () => { resolveReopen(res({ error: 'boom' }, 500)); });
    expect(await screen.findByTestId('ticket-assist-conversation-error')).toBeTruthy();
    expect(screen.queryByTestId('ticket-assist-conversation-related')).toBeNull();
  });

  it('when this ticket\'s own fetch ends unavailable, the list goes too', async () => {
    let home = 0;
    routeFetch({
      'tk-1': () => (home++ === 0
        ? res({ messages: MESSAGES, truncated: false, source: null, related: RELATED })
        : res({ error: 'Conversation not found' }, 404)),
      'tk-3': () => res({ messages: OTHER, truncated: false }),
    });
    openDrawer();
    await screen.findByTestId('ticket-assist-conversation-related');
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]!);
    await waitFor(() => expect(screen.getByText('Earlier printer trouble')).toBeTruthy());
    fireEvent.click(screen.getByTestId('ticket-assist-conversation-back'));
    expect(await screen.findByTestId('ticket-assist-conversation-unavailable')).toBeTruthy();
    expect(screen.queryByTestId('ticket-assist-conversation-related')).toBeNull();
  });

  it('a selection never survives a ticket change: A → B → A shows A\'s own conversation', async () => {
    routeFetch({
      'tk-1': () => res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }),
      'tk-3': () => res({ messages: OTHER, truncated: false }),
      'tk-5': () => res({ messages: [{ role: 'user', text: 'Brand new ticket', createdAt: '2026-12-07T11:00:00.000Z' }], truncated: false }),
    });
    const { rerender } = render(<TicketAssistConversation ticketId="tk-1" open onClose={vi.fn()} />);
    await screen.findByTestId('ticket-assist-conversation-related');
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]!);
    await waitFor(() => expect(screen.getByText('Earlier printer trouble')).toBeTruthy());

    rerender(<TicketAssistConversation ticketId="tk-5" open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('Brand new ticket')).toBeTruthy());
    rerender(<TicketAssistConversation ticketId="tk-1" open onClose={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('My printer is offline')).toBeTruthy());
    expect(fetchMock).toHaveBeenLastCalledWith('/tickets/tk-1/assist-conversation');
    expect(screen.queryByText('Earlier printer trouble')).toBeNull();
    expect(screen.queryByTestId('ticket-assist-conversation-back')).toBeNull();
    expect(screen.getAllByTestId('ticket-assist-conversation-related-row').some((r) => r.hasAttribute('aria-current'))).toBe(false);
  });

  it('the current row is identified by its request, not its ticket', async () => {
    routeFetch({
      'tk-1': () => res({
        messages: MESSAGES, truncated: false, source: null,
        related: [
          { requestId: 'rq-a', ticketId: 'tk-3', ticketNumber: 'T-2026-0042', startedAt: '2026-12-06T09:00:00.000Z' },
          { requestId: 'rq-b', ticketId: 'tk-3', ticketNumber: 'T-2026-0042', startedAt: '2026-12-05T09:00:00.000Z' },
        ],
      }),
      'tk-3': () => res({ messages: OTHER, truncated: false }),
    });
    openDrawer();
    await screen.findByTestId('ticket-assist-conversation-related');
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[1]!);
    await waitFor(() => expect(screen.getByText('Earlier printer trouble')).toBeTruthy());
    const rows = screen.getAllByTestId('ticket-assist-conversation-related-row');
    expect(rows.map((r) => r.getAttribute('aria-current'))).toEqual([null, 'true']);
  });

  it('the list is labelled by its heading', async () => {
    fetchMock.mockResolvedValue(res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }));
    openDrawer();
    expect(await screen.findByRole('region', { name: 'Other conversations on this request' })).toBeTruthy();
  });

  it('reopening the drawer starts on this ticket\'s conversation', async () => {
    routeFetch({
      'tk-1': () => res({ messages: MESSAGES, truncated: false, source: null, related: RELATED }),
      'tk-3': () => res({ messages: OTHER, truncated: false }),
    });
    openDrawer();
    await screen.findAllByTestId('ticket-assist-conversation-message');
    fireEvent.click(screen.getAllByTestId('ticket-assist-conversation-related-row')[0]!);
    await waitFor(() => expect(screen.getByText('Earlier printer trouble')).toBeTruthy());
    fireEvent.click(screen.getByTestId('ticket-assist-conversation-close'));
    fireEvent.click(screen.getByTestId('opener'));
    await waitFor(() => expect(screen.getByText('My printer is offline')).toBeTruthy());
    expect(fetchMock).toHaveBeenLastCalledWith('/tickets/tk-1/assist-conversation');
  });
});
