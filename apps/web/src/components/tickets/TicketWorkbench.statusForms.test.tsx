// #14905: the resolve and pending forms with a slow answer, a lost answer, and
// another person who was faster.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../stores/auth', async (importOriginal) => {
  const { create } = await import('zustand');
  const grants = [{ resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'read' }];
  return {
    ...(await importOriginal<typeof import('../../stores/auth')>()),
    fetchWithAuth: vi.fn(),
    useAuthStore: create(() => ({ user: { id: 'u-1', permissions: grants }, tokens: null, sessionGeneration: 1 })),
  };
});
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketTimeBilling', () => ({ default: () => null }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import TicketWorkbench from './TicketWorkbench';
import { fetchWithAuth } from '../../stores/auth';
import { resetTicketSessionStoreForTests } from '../../stores/ticketSessionStore';
import { clearTicketComposerDrafts } from '../../lib/ticketComposerDrafts';
import { makeTicketDetail } from './ticketRecordTestHelpers';
import type { TicketDetail } from './ticketConfig';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const lost = (): Promise<Response> => Promise.reject(new TypeError('Failed to fetch'));
const ticket = (id: string, over: Partial<TicketDetail> = {}) => makeTicketDetail({ id, internalNumber: `N-${id}`, status: 'open', ...over });
let post: () => Promise<Response>;
let read: (id: string) => Promise<Response>;

const sent = (path: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([url, init]) => url === path && init?.method === 'POST');
const note = () => screen.getByTestId('ticket-workbench-resolve-note');
const submit = () => screen.getByTestId('ticket-workbench-resolve-submit');
const messages = () => showToast.mock.calls.map(([t]) => `${(t as { type: string }).type}: ${(t as { message: string }).message}`);
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

beforeEach(() => {
  vi.clearAllMocks();
  resetTicketSessionStoreForTests();
  clearTicketComposerDrafts();
  post = async () => json({ data: ticket('tk-1', { status: 'resolved', resolutionNote: 'My note' }) });
  read = async (id) => json({ data: ticket(id) });
  vi.mocked(fetchWithAuth).mockImplementation(async (url, init) => {
    const id = /^\/tickets\/(tk-\d)$/.exec(String(url))?.[1];
    if (init?.method === 'POST') return String(url).endsWith('/status') ? post() : json({ success: true });
    return id ? read(id) : json({ success: true });
  });
});

async function openForm(status = 'resolved', props = {}) {
  const view = render(<TicketWorkbench ticketId="tk-1" {...props} />);
  await screen.findByTestId('ticket-workbench-status');
  fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: status } });
  return view;
}
async function resolve(text = 'My note', props = {}) {
  const view = await openForm('resolved', props);
  fireEvent.change(note(), { target: { value: text } });
  fireEvent.click(submit());
  return view;
}

describe('a slow answer', () => {
  it.each([
    ['resolved', 'ticket-workbench-resolve-submit', 'Resolve ticket'],
    ['pending', 'ticket-workbench-pending-submit', 'Set pending'],
  ])('%s is sent once, and the button says that it works and keeps the focus', async (status, id, label) => {
    let answer!: (r: Response) => void;
    post = () => new Promise((resolvePost) => { answer = resolvePost; });
    await openForm(status);
    if (status === 'resolved') fireEvent.change(note(), { target: { value: 'My note' } });
    const button = screen.getByTestId(id);
    expect(button).toHaveTextContent(label);
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveTextContent('Saving…');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    expect(sent('/tickets/tk-1/status')).toHaveLength(1);
    await act(async () => answer(json({ error: 'No' }, 409)));
    // Refused: as it was, and it can be pressed again.
    expect(screen.getByTestId(id)).toHaveTextContent(label);
    expect(screen.getByTestId(id)).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId(id));
    await waitFor(() => expect(sent('/tickets/tk-1/status')).toHaveLength(2));
    await act(async () => answer(json({ data: ticket('tk-1', { status: 'resolved', resolutionNote: 'My note' }) })));
    expect(screen.queryByTestId(id)).toBeNull();
  });

  it('on one ticket does not hold the form of the next', async () => {
    post = () => new Promise(() => {});
    const view = await resolve();
    view.rerender(<TicketWorkbench ticketId="tk-2" />);
    await screen.findByText('N-tk-2');
    fireEvent.change(screen.getByTestId('ticket-workbench-status'), { target: { value: 'resolved' } });
    fireEvent.change(note(), { target: { value: 'Second' } });
    expect(submit()).toHaveTextContent('Resolve ticket');
    fireEvent.click(submit());
    await flush();
    expect(sent('/tickets/tk-2/status')).toHaveLength(1);
  });
});
