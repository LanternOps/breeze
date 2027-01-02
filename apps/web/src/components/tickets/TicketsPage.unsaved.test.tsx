import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import TicketsPage from './TicketsPage';
import { fetchWithAuth } from '../../stores/auth';
import { runLogoutHooks } from '@/stores/logoutHooks';
import { resetTypingCadence } from '@/lib/keyboard/bareKeyGuard';
import { jsonResponse as json, makeTicketDetail, setViewport } from './ticketRecordTestHelpers';

// The queue with the real ticket in it: a step away from a ticket whose due date is not saved asks first.

vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => {} }) }));
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-me', name: 'Me', permissions: [{ resource: 'tickets', action: 'read' }, { resource: 'tickets', action: 'write' }, { resource: 'tickets', action: 'manage' }] }, tokens: null, sessionGeneration: 1 };
  return {
    fetchAndApplyPreferences: vi.fn(async () => {}),
    fetchWithAuth: vi.fn(),
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((selector?: (s: unknown) => unknown) => (selector ? selector(state) : state), { subscribe: vi.fn(), getState: () => state }),
  };
});
vi.mock('./TicketPartsCard', () => ({ default: () => null }));
vi.mock('./TicketChecklistCard', () => ({ default: () => null }));
vi.mock('./TicketLinksCard', () => ({ default: () => null }));
vi.mock('./TicketEndpointPanel', () => ({ default: () => null }));
vi.mock('./useTicketEndpoint', () => ({ useTicketEndpoint: () => ({ state: { kind: 'loading' }, session: null, alerts: null }) }));
// Only the confirm button of the dialog: the merge itself, and its answer.
vi.mock('./MergeTicketDialog', () => ({
  default: ({ source, onMerged }: { source: { id: string }; onMerged: (s: { id: string; internalNumber: string | null }) => void }) => (
    <button data-testid="merge-now" onClick={() => {
      void fetchWithAuth(`/tickets/${source.id}/merge`, { method: 'POST' }).then(() => onMerged({ id: 'tk-2', internalNumber: 'T-1002' }));
    }} />
  ),
}));
vi.mock('./InboundReviewQueue', () => ({ default: () => null }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../lib/ticketConfigApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const UUID = '33333333-3333-4333-8333-333333333333';
const TICKETS = [
  makeTicketDetail({ id: 'tk-1', internalNumber: 'T-1001', subject: 'Printer' }),
  makeTicketDetail({ id: 'tk-2', internalNumber: 'T-1002', subject: 'VPN' }),
  makeTicketDetail({ id: UUID, internalNumber: 'T-1003', subject: 'Laptop' }),
];
const fetchMock = vi.mocked(fetchWithAuth);
let writes: Array<(r: Response) => Promise<void>> = [];

const go = (hash: string) => act(() => {
  window.location.hash = hash;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
});
const press = (key: string) => { resetTypingCadence(); fireEvent.keyDown(document.body, { key }); };
const address = () => window.location.pathname + window.location.hash;
const detailsTab = () => screen.getByTestId('ticket-workbench-tab-details');
const subject = (text: string) => waitFor(() => expect(screen.getByTestId('ticket-workbench-subject')).toHaveTextContent(text));

const originalMatchMedia = window.matchMedia;
beforeAll(() => {
  // eslint-disable-next-line no-new-func -- our own committed file: the script every page loads before the router
  new Function(readFileSync(join(process.cwd(), 'public/same-page-history.js'), 'utf8'))();
});
beforeEach(() => {
  vi.clearAllMocks();
  runLogoutHooks();
  writes = [];
  setViewport(false);
  window.localStorage.clear();
  history.pushState({ index: 1, scrollX: 0, scrollY: 0 }, '', '/tickets');
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (init?.method === 'PATCH' || init?.method === 'DELETE' || url.endsWith('/merge')) {
      return new Promise<Response>((resolve) => { writes.push((r) => act(async () => resolve(r))); });
    }
    if (url === '/tickets/stats') return json({ data: { open: 3, unassigned: 3, mine: 0, breached: 0 } });
    if (url.startsWith('/tickets?')) return json({ data: TICKETS });
    if (url === '/ticket-categories' || url === '/users') return json({ data: [] });
    const id = /^\/tickets\/([^/?]+)$/.exec(url)?.[1];
    if (id) return json({ data: TICKETS.find((t) => t.id === id) });
    return json({ success: true });
  });
});
afterEach(() => { window.matchMedia = originalMatchMedia; history.replaceState(null, '', '/tickets'); });

const due = () => screen.getByTestId<HTMLInputElement>('ticket-workbench-due');
const question = () => screen.queryByTestId('settings-discard-dialog');
const stay = () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
const discard = () => fireEvent.click(screen.getByTestId('settings-discard-confirm'));
const pick = (day: string) => { fireEvent.change(due(), { target: { value: day } }); fireEvent.blur(due()); };
const failedDay = async () => { pick('2026-09-09'); await writes.shift()!(json({ error: 'no' }, 500)); };
const open = async (hash = '#T-1001&tab=details') => {
  window.location.hash = hash;
  render(<TicketsPage />);
  await subject('Printer');
};
const board = () => waitFor(() => expect(screen.queryByTestId('ticket-workbench')).toBeNull());

describe('a step away from a ticket with a due date that is not saved', () => {
  it.each([
    ['j', () => press('j')],
    ['the next button', () => fireEvent.click(screen.getByTestId('ticket-focus-next'))],
  ])('to the next one with %s: asks, and Stay keeps the day', async (_name, step) => {
    const confirm = vi.spyOn(window, 'confirm');
    await open();
    await failedDay();
    step();
    expect(question()).toHaveTextContent('What you entered on this ticket has not been saved. Leaving the ticket discards it.');
    stay();
    expect(question()).toBeNull();
    expect(due()).toHaveValue('2026-09-09');
    await subject('Printer');

    step();
    discard();
    await subject('VPN');
    expect(question()).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    // The answer was for that step alone.
    await failedDay();
    step();
    expect(question()).not.toBeNull();
  });

  it.each([
    ['Escape', () => press('Escape')],
    ['the button', () => fireEvent.click(screen.getByTestId('ticket-focus-back'))],
    ['Back of the browser', () => act(() => history.back())],
  ])('back to the board with %s: asks once', async (_name, step) => {
    render(<TicketsPage />);
    fireEvent.click(await screen.findByText('Printer'));
    await subject('Printer');
    await failedDay();
    step();
    await waitFor(() => expect(question()).not.toBeNull());
    stay();
    await subject('Printer');
    expect(due()).toHaveValue('2026-09-09');
    expect(address()).toContain('T-1001');

    step();
    await waitFor(() => expect(question()).not.toBeNull());
    discard();
    await board();
    expect(question()).toBeNull();
    expect(address()).toBe('/tickets');
  });

  it('to another ticket by a link on the page: asks; a tab of the same ticket does not', async () => {
    await open('#T-1001');
    await failedDay();
    fireEvent.click(detailsTab());
    act(() => history.back());
    await waitFor(() => expect(address()).toBe('/tickets#T-1001'));
    expect(question()).toBeNull();
    act(() => { window.location.hash = '#T-1002'; });
    await waitFor(() => expect(question()).not.toBeNull());
    await subject('Printer');
    discard();
    await subject('VPN');
  });

  it('asks nothing when the day was saved, is on its way, or nothing was typed', async () => {
    await open();
    press('j');
    await subject('VPN');
    pick('2026-09-09');
    press('k');
    await subject('Printer');
    await writes.shift()!(json({ data: {} }));
    pick('2026-09-10');
    TICKETS[0]!.dueDate = '2026-09-10T00:00:00.000Z';
    await writes.shift()!(json({ data: {} }));
    TICKETS[0]!.dueDate = null;
    press('j');
    await subject('VPN');
    expect(question()).toBeNull();
  });

  it('asks nothing when the ticket was deleted', async () => {
    render(<TicketsPage />);
    fireEvent.click(await screen.findByText('Printer'));
    await subject('Printer');
    await failedDay();
    fireEvent.click(screen.getByTestId('ticket-workbench-more'));
    fireEvent.click(await screen.findByTestId('ticket-delete-button'));
    fireEvent.click(await screen.findByTestId('ticket-delete-confirm'));
    await waitFor(() => expect(writes).toHaveLength(1));
    await writes.shift()!(json({ success: true }));
    await board();
    expect(question()).toBeNull();
  });
});
