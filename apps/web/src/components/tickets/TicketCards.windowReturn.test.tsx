import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneElement, type ReactElement } from 'react';

// Somebody comes back to the window of a ticket: the cards beside the
// conversation read again, and nobody notices unless something has changed.
const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => {
  const state = { user: { id: 'u-1', permissions: [{ resource: '*', action: '*' }] }, tokens: null };
  return {
    fetchWithAuth,
    registerOrgIdProvider: vi.fn(),
    useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state }),
  };
});
const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));

import TicketChecklistCard from './TicketChecklistCard';
import TicketLinksCard from './TicketLinksCard';
import TicketPartsCard from './TicketPartsCard';
import TicketTimeBilling from './TicketTimeBilling';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const part = (id: string) => ({ id, description: `Part ${id}`, quantity: '1.00', unitPrice: '10.00', costBasis: null, isBillable: true, catalogItemId: null, billingStatus: 'not_billed', currencyCode: 'EUR' });
const time = (id: string) => ({ id, startedAt: '2026-06-12T09:00:00Z', endedAt: '2026-06-12T09:45:00Z', durationMinutes: 45, description: `Work ${id}`, isBillable: true, userName: 'Sam' });
const step = (id: string) => ({ id, ticketId: 'tk-1', label: `Step ${id}`, detail: null, position: 0, done: false, doneAt: null, doneByUserId: null, source: 'manual', sourceTemplateItemId: null, operatorTaskId: null, createdAt: '2026-06-01T00:00:00Z' });
const link = (id: string) => ({ id, direction: 'outgoing', linkType: 'related', other: { id: `t-${id}`, ticketNumber: `T-${id}`, subject: 'Other', status: 'open', ticketType: 'incident' } });

let ids: string[];
let status: number;
let hold: Promise<void> | null;
const reads = (path: string) => fetchWithAuth.mock.calls.filter(([url, init]) => String(url).startsWith(path) && !init?.method).length;
/** Somebody comes back after longer than a read of the part holds the next one back. */
const comeBack = (seconds = 31) => act(async () => {
  vi.setSystemTime(Date.now() + seconds * 1000);
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
});

afterEach(() => { vi.useRealTimers(); });
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  ids = ['1'];
  status = 200;
  hold = null;
  showToast.mockReset();
  fetchWithAuth.mockReset();
  fetchWithAuth.mockImplementation(async (input: string) => {
    const url = String(input);
    const answer = (body: unknown) => json(status === 200 ? body : { error: 'no' }, status);
    const now = [...ids];
    if (/^\/tickets\/tk-[12]\/(parts|time-entries|billing-summary|checklist|links)/.test(url) && hold) await hold;
    if (url === '/tickets/tk-1/parts') return answer({ data: now.map(part) });
    if (url.startsWith('/tickets/tk-1/time-entries')) return answer({ data: now.map(time), total: now.length });
    if (/^\/tickets\/tk-[12]\/billing-summary$/.test(url)) return answer({ data: { time: { totalMinutes: 45 * now.length, billableMinutes: 0, billableAmounts: [] }, parts: { partsCount: 0, billableTotals: [] } } });
    if (/^\/tickets\/tk-[12]\/checklist$/.test(url)) return answer({ data: { items: now.map(step), done: 0, total: now.length } });
    if (url === '/tickets/tk-1/links') return answer({ data: now.map(link) });
    if (url.startsWith('/billing-profiles')) return json({ workTypes: [] });
    return json({ data: [] });
  });
});

const CARDS: Array<[name: string, path: string, card: ReactElement, row: string, trouble: string, retry: string]> = [
  ['time', '/tickets/tk-1/time-entries', <TicketTimeBilling ticketId="tk-1" />, 'ticket-billing-delete-', 'ticket-billing-error', 'ticket-billing-retry'],
  ['parts', '/tickets/tk-1/parts', <TicketPartsCard ticketId="tk-1" />, 'ticket-part-', 'ticket-parts-error', 'ticket-parts-retry'],
  ['checklist', '/tickets/tk-1/checklist', <TicketChecklistCard ticketId="tk-1" />, 'ticket-checklist-item-', 'ticket-checklist-error', 'ticket-checklist-retry'],
  ['related tickets', '/tickets/tk-1/links', <TicketLinksCard ticketId="tk-1" orgId="org-1" canWrite />, 'ticket-link-row-', 'ticket-links-error', 'ticket-links-retry'],
];

it('a person without the time entries is not asked for again at every return', async () => {
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
  status = 403;
  render(<TicketTimeBilling ticketId="tk-1" />);
  await act(async () => {});
  const before = reads('/tickets/tk-1/time-entries');
  expect(before).toBeGreaterThan(0);
  await comeBack(10);
  expect(reads('/tickets/tk-1/time-entries')).toBe(before);
  await comeBack(21);
  expect(reads('/tickets/tk-1/time-entries')).toBe(before + 1);
  await comeBack(10);
  expect(reads('/tickets/tk-1/time-entries')).toBe(before + 1);
  quiet.mockRestore();
});

describe.each(CARDS)('back in the window: %s', (_name, path, card, row, trouble, retry) => {
  it('shows what was added meanwhile, with one read and no loading state', async () => {
    const { container } = render(card);
    await screen.findByTestId(`${row}1`);
    await act(async () => {});
    const before = reads(path);
    let answerNow = () => {};
    hold = new Promise((resolve) => { answerNow = resolve; });
    ids = ['1', '2'];
    const shown = container.innerHTML;
    await comeBack();
    expect(reads(path)).toBe(before + 1);
    expect(container.innerHTML).toBe(shown);
    await act(async () => { answerNow(); });
    expect(await screen.findByTestId(`${row}2`)).toBeInTheDocument();
  });

  it('asks nothing within half a minute of its last read, and once at the first return after that', async () => {
    render(card);
    await screen.findByTestId(`${row}1`);
    await act(async () => {});
    const before = reads(path);
    await comeBack(10);
    expect(reads(path)).toBe(before);
    await comeBack(21);
    expect(reads(path)).toBe(before + 1);
    await comeBack(10);
    expect(reads(path)).toBe(before + 1);
  });

  it.each([500, 403])('says nothing when the read fails with %i, and keeps what it shows', async (failed) => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(card);
    await screen.findByTestId(`${row}1`);
    await act(async () => {});
    const shown = container.innerHTML;
    status = failed;
    const before = reads(path);
    await comeBack();
    expect(reads(path)).toBe(before + 1);
    expect(container.innerHTML).toBe(shown);
    expect(screen.queryByTestId(trouble)).toBeNull();
    expect(showToast).not.toHaveBeenCalled();
    quiet.mockRestore();
  });

  it('a first read that failed holds nothing back, and a retry counts as the last read', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    status = 500;
    render(card);
    await screen.findByTestId(trouble);
    const before = reads(path);
    await comeBack(5);
    expect(reads(path)).toBe(before + 1);
    vi.setSystemTime(Date.now() + 60_000);
    status = 200;
    await act(async () => { fireEvent.click(screen.getByTestId(retry)); });
    await screen.findByTestId(`${row}1`);
    expect(reads(path)).toBe(before + 2);
    await comeBack(10);
    expect(reads(path)).toBe(before + 2);
    await comeBack(20);
    expect(reads(path)).toBe(before + 3);
    quiet.mockRestore();
  });

  it('counts for another ticket from the read of that one', async () => {
    const { rerender } = render(card);
    await screen.findByTestId(`${row}1`);
    vi.setSystemTime(Date.now() + 60_000);
    const other = path.replace('tk-1', 'tk-2');
    await act(async () => { rerender(cloneElement(card, { ticketId: 'tk-2' } as object)); });
    const before = reads(other);
    expect(before).toBeGreaterThan(0);
    await comeBack(10);
    expect(reads(other)).toBe(before);
  });
});

describe('back in the window, the parts after a change of the person', () => {
  it('are read at once, and the next return within half a minute asks nothing', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-1'));
    vi.setSystemTime(Date.now() + 60_000);
    const before = reads('/tickets/tk-1/parts');
    await act(async () => { fireEvent.click(await screen.findByTestId('ticket-part-delete-confirm')); });
    expect(reads('/tickets/tk-1/parts')).toBe(before + 1);
    await comeBack(10);
    expect(reads('/tickets/tk-1/parts')).toBe(before + 1);
    await comeBack(20);
    expect(reads('/tickets/tk-1/parts')).toBe(before + 2);
  });

  it('whose read after it failed are read at the next return', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-part-delete-1'));
    const answer = fetchWithAuth.getMockImplementation()!;
    fetchWithAuth.mockImplementation((url: string, init?: RequestInit) => init?.method ? Promise.resolve(json({ success: true })) : answer(url, init));
    status = 500;
    await act(async () => { fireEvent.click(await screen.findByTestId('ticket-part-delete-confirm')); });
    status = 200;
    const before = reads('/tickets/tk-1/parts');
    await comeBack(5);
    expect(reads('/tickets/tk-1/parts')).toBe(before + 1);
  });
});

describe('back in the window, with something half typed', () => {
  it('a new part stays in its form', async () => {
    render(<TicketPartsCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-parts-add-toggle'));
    fireEvent.change(screen.getByTestId('ticket-parts-form-description'), { target: { value: 'RAM' } });
    ids = ['1', '2'];
    await comeBack();
    await screen.findByTestId('ticket-part-2');
    expect(screen.getByTestId('ticket-parts-form-description')).toHaveValue('RAM');
  });

  it('a step being changed stays, also when somebody else has deleted it', async () => {
    ids = ['1', '2'];
    render(<TicketChecklistCard ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-checklist-edit-1'));
    fireEvent.change(screen.getByTestId('ticket-checklist-edit-label-1'), { target: { value: 'Half' } });
    ids = ['2'];
    await comeBack();
    expect(screen.getByTestId('ticket-checklist-edit-label-1')).toHaveValue('Half');
  });

  it('a new step stays when the last one is gone', async () => {
    render(<TicketChecklistCard ticketId="tk-1" />);
    await screen.findByTestId('ticket-checklist-item-1');
    fireEvent.change(screen.getByTestId('ticket-checklist-add-input'), { target: { value: 'Half' } });
    ids = [];
    await comeBack();
    expect(screen.queryByTestId('ticket-checklist-item-1')).toBeNull();
    expect(screen.getByTestId('ticket-checklist-add-input')).toHaveValue('Half');
  });
});
