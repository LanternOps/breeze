import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InvoicesPage from './InvoicesPage';
import { MissingRateList } from './shared/MissingRateList';
import { fetchWithAuth } from '../../stores/auth';

type Perm = { resource: string; action: string };
const ADMIN: Perm[] = [{ resource: '*', action: '*' }];
const state = vi.hoisted(() => ({ user: { id: 'tech-me', permissions: [] as { resource: string; action: string }[] } }));

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(state),
    { getState: () => ({ tokens: null }) },
  ),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

// 2026-06-03 is a Wednesday: its timesheet week starts on 2026-06-01.
const MINE = { timeEntryId: 'te-1', ticketId: 't-1', description: 'Printer repair', hours: '2.00', day: '2026-06-03', technicianId: 'tech-me' };
const THEIRS = { timeEntryId: 'te-2', ticketId: null, description: 'Server move', hours: '1.00', day: '2026-06-04', technicianId: 'tech-other' };
const DRAFT = { invoice: { id: 'inv-9' }, blockedByCurrency: [], missingRate: [MINE, THEIRS], heldForHourBlock: { count: 0, hours: 0 } };

let assembleAnswer: () => Promise<Response>;
const assembleCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/invoices/assemble'));
const listCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/invoices?'));

beforeEach(() => {
  vi.clearAllMocks();
  state.user.permissions = ADMIN;
  window.location.hash = '';
  assembleAnswer = async () => json({ data: DRAFT });
  fetchMock.mockImplementation(async (input: string) => {
    if (input.startsWith('/orgs/organizations')) return json({ data: [{ id: 'org-1', name: 'Acme Corp' }, { id: 'org-2', name: 'Globex' }] });
    if (input.startsWith('/orgs/sites')) return json({ data: [] });
    if (input.endsWith('/invoices/assemble')) return assembleAnswer();
    return json({ data: [] });
  });
});

async function openAndAssemble() {
  render(<InvoicesPage />);
  await waitFor(() => expect(listCalls().length).toBeGreaterThan(0));
  fireEvent.click(screen.getByTestId('invoices-assemble-open'));
  await waitFor(() => expect(within(screen.getByTestId('invoices-assemble-org')).getByText('Acme Corp')).toBeInTheDocument());
  fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-1' } });
  fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
}

describe('InvoicesPage — work that the draft left out', () => {
  it('stays on the page and lists the entries without a rate, with a link to the draft', async () => {
    await openAndAssemble();
    const dialog = await screen.findByTestId('invoices-left-out');

    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toHaveAccessibleName('2 time entries are not on the draft');
    expect(within(dialog).getByTestId('invoices-left-out-missing-rate-te-1')).toHaveTextContent(/Printer repair.*2/);
    expect(within(dialog).getByTestId('invoices-left-out-missing-rate-te-2')).toHaveTextContent(/Server move.*1/);
    expect(within(dialog).getByTestId('invoices-left-out-open-draft')).toHaveAttribute('href', '/billing/invoices/inv-9');
    // A second press of Assemble would make a second draft with the same work.
    expect(screen.queryByTestId('invoices-assemble-submit')).toBeNull();
  });

  it('"Set rate" opens the entry in its week on the timesheet of its technician, and names the entry', async () => {
    await openAndAssemble();
    const link = await screen.findByTestId('invoices-left-out-set-rate-te-2');
    expect(link).toHaveAttribute('href', '/timesheet#week=2026-06-01&tech=tech-other&entry=te-2');
    expect(link).toHaveAccessibleName('Set rate for Server move (opens in a new tab)');
    // The list exists only here: the next entry must still be there after the first rate.
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('reads the list again, so that the new draft is in it, and closes', async () => {
    let answer!: (r: Response) => void;
    assembleAnswer = () => new Promise((resolve) => { answer = resolve; });
    await openAndAssemble();
    await waitFor(() => expect(assembleCalls()).toHaveLength(1));
    const before = listCalls().length;
    await act(async () => { answer(json({ data: DRAFT })); });
    await screen.findByTestId('invoices-left-out');
    await waitFor(() => expect(listCalls().length).toBeGreaterThan(before));
    fireEvent.click(screen.getByTestId('invoices-left-out-close'));
    expect(screen.queryByTestId('invoices-left-out')).toBeNull();
    expect(screen.getByTestId('invoices-page')).toBeInTheDocument();
  });

  it('a click beside the dialog does not close it, since the list exists only here', async () => {
    await openAndAssemble();
    await screen.findByTestId('invoices-left-out');
    const beside = document.querySelector('.dialog-backdrop') as HTMLElement;
    expect(beside).not.toBeNull();
    fireEvent.click(beside);
    expect(screen.getByTestId('invoices-left-out')).toBeInTheDocument();
  });

  it('says how many entries have no rate, in a box of half the window', async () => {
    await openAndAssemble();
    expect(await screen.findByTestId('invoices-left-out-missing-rate-count')).toHaveTextContent('2 time entries with no hourly rate');
    const list = screen.getByRole('list', { name: '2 time entries with no hourly rate' });
    expect(list).toHaveClass('max-h-[50vh]');
  });

  it('names the ticket of an entry as a link, when the answer has its number', async () => {
    assembleAnswer = async () => json({ data: { ...DRAFT, missingRate: [{ ...MINE, ticketNumber: 'T-2026-0042' }, { ...MINE, timeEntryId: 'te-3' }, THEIRS] } });
    await openAndAssemble();
    const link = await screen.findByTestId('invoices-left-out-ticket-te-1');
    expect(link).toHaveTextContent('T-2026-0042');
    expect(link).toHaveAttribute('href', '/tickets/t-1');
    // The list exists only here.
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAccessibleName('Ticket T-2026-0042 (opens in a new tab)');
    expect(screen.queryByTestId('invoices-left-out-ticket-te-3')).toBeNull();
    expect(screen.queryByTestId('invoices-left-out-ticket-te-2')).toBeNull();
  });

  it('does not link the ticket that the person is on', () => {
    render(<MissingRateList entries={[{ ...MINE, ticketNumber: 'T-2026-0042' }]} testIdPrefix="x" onTicketId="t-1" />);
    expect(screen.getByTestId('x-missing-rate-te-1')).toHaveTextContent('Printer repair');
    expect(screen.queryByRole('link', { name: /T-2026-0042/ })).toBeNull();
  });

  it('lists the oldest day first, and entries without a day at the end', async () => {
    const noDay = { ...MINE, timeEntryId: 'te-3', description: 'Phone call', day: undefined };
    assembleAnswer = async () => json({ data: { ...DRAFT, missingRate: [noDay, THEIRS, MINE] } });
    await openAndAssemble();
    const list = await screen.findByTestId('invoices-left-out-missing-rate');
    expect(within(list).getAllByRole('listitem').map((row) => row.getAttribute('data-testid')))
      .toEqual(['te-1', 'te-2', 'te-3'].map((id) => `invoices-left-out-missing-rate-${id}`));
  });

  it.each([
    ['the draft exists', () => json({ data: { ...DRAFT, missingRate: [], heldForHourBlock: { count: 2, hours: 1.5 } } })],
    ['there is nothing else to invoice', () => json({ error: 'No work', code: 'NOTHING_TO_INVOICE', details: { heldForHourBlock: { count: 2, hours: 1.5 } } }, false, 409)],
  ])('writes held hours the way numbers are written here: %s', async (_case, answer) => {
    localStorage.setItem('breeze.locale', 'de-DE');
    try {
      assembleAnswer = async () => answer();
      await openAndAssemble();
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning', message: expect.stringContaining('1,5'),
      })));
    } finally { localStorage.removeItem('breeze.locale'); }
  });

  it('moves the keyboard into the list, and back to "New invoice" when it closes', async () => {
    render(<InvoicesPage />);
    const opener = await screen.findByTestId('invoices-assemble-open');
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => expect(within(screen.getByTestId('invoices-assemble-org')).getByText('Acme Corp')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-1' } });
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
    const list = await screen.findByTestId('invoices-left-out-missing-rate');
    await waitFor(() => expect(list).toHaveFocus());
    fireEvent.keyDown(list, { key: 'Escape' });
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('names work in another currency and held hours in the same place', async () => {
    assembleAnswer = async () => json({ data: {
      ...DRAFT, blockedByCurrency: [{ currencyCode: 'CAD', count: 4, amount: '80.00' }], heldForHourBlock: { count: 2, hours: 1.5 },
    } });
    await openAndAssemble();
    const dialog = await screen.findByTestId('invoices-left-out');
    expect(dialog).toHaveTextContent(/4 unbilled items priced in CAD/);
    expect(dialog).toHaveTextContent(/2 time entries \(1.5 hours\) are held/);
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' }));
  });

  it('still opens the draft at once when nothing lacks a rate', async () => {
    assembleAnswer = async () => json({ data: { ...DRAFT, missingRate: [] } });
    await openAndAssemble();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-9'));
    expect(screen.queryByTestId('invoices-left-out')).toBeNull();
  });

  it('an answer that arrives after Cancel still says what was left out', async () => {
    let answer!: (r: Response) => void;
    assembleAnswer = () => new Promise((resolve) => { answer = resolve; });
    await openAndAssemble();
    await waitFor(() => expect(assembleCalls()).toHaveLength(1));
    fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
    expect(assembleCalls()).toHaveLength(1);
    fireEvent.click(screen.getByText('Cancel'));
    await act(async () => { answer(json({ data: DRAFT })); });
    expect(await screen.findByTestId('invoices-left-out')).toBeInTheDocument();
  });

  describe('whose work it is', () => {
    const named = () => ({ data: { ...DRAFT, missingRate: [{ ...MINE, technicianName: 'Tech Me' }, { ...THEIRS, technicianName: 'Tech Other' }] } });

    it('stands in the line of each entry for a person who may see the time of others', async () => {
      assembleAnswer = async () => json(named());
      await openAndAssemble();
      expect(await screen.findByTestId('invoices-left-out-missing-rate-te-1')).toHaveTextContent('Printer repair · Tech Me · ');
      expect(screen.getByTestId('invoices-left-out-missing-rate-te-2')).toHaveTextContent('Server move · Tech Other · ');
    });

    it('is not said to anybody else', async () => {
      state.user.permissions = ['read', 'write', 'manage_billing'].map((action) => ({ resource: 'time_entries', action }))
        .concat({ resource: 'invoices', action: 'write' });
      assembleAnswer = async () => json(named());
      await openAndAssemble();
      expect(await screen.findByTestId('invoices-left-out-missing-rate')).not.toHaveTextContent(/Tech (Me|Other)/);
    });
  });

  describe('a person who may not set a rate', () => {
    const INVOICES: Perm[] = [{ resource: 'invoices', action: 'read' }, { resource: 'invoices', action: 'write' }];
    const TIME: Perm[] = [{ resource: 'time_entries', action: 'read' }, { resource: 'time_entries', action: 'write' }];

    it('sees who can, and no link that would be refused', async () => {
      state.user.permissions = [...INVOICES, ...TIME];
      await openAndAssemble();
      await screen.findByTestId('invoices-left-out');
      expect(screen.queryByTestId('invoices-left-out-set-rate-te-1')).toBeNull();
      expect(screen.queryByTestId('invoices-left-out-set-rate-te-2')).toBeNull();
      expect(screen.getByTestId('invoices-left-out-rate-rights')).toHaveTextContent(/administrator/);
    });

    it('with the billing right sets rates on their own entries; the entry of a colleague says who can', async () => {
      state.user.permissions = [...INVOICES, ...TIME, { resource: 'time_entries', action: 'manage_billing' }];
      await openAndAssemble();
      await screen.findByTestId('invoices-left-out');
      expect(screen.getByTestId('invoices-left-out-set-rate-te-1')).toBeInTheDocument();
      expect(screen.queryByTestId('invoices-left-out-set-rate-te-2')).toBeNull();
      expect(screen.getByTestId('invoices-left-out-rate-rights')).toBeInTheDocument();
    });

    it('may not set the rate of their own entry once it is approved', async () => {
      state.user.permissions = [...INVOICES, ...TIME, { resource: 'time_entries', action: 'manage_billing' }];
      const open = { ...MINE, timeEntryId: 'te-3', description: 'Phone call', isApproved: false };
      assembleAnswer = async () => json({ data: { ...DRAFT, missingRate: [{ ...MINE, isApproved: true }, open] } });
      await openAndAssemble();
      await screen.findByTestId('invoices-left-out');
      expect(screen.queryByTestId('invoices-left-out-set-rate-te-1')).toBeNull();
      expect(screen.getByTestId('invoices-left-out-set-rate-te-3')).toBeInTheDocument();
      expect(screen.getByTestId('invoices-left-out-rate-rights')).toHaveTextContent(/until those are approved/);
    });

    it('an administrator sets the rate of an approved entry too', async () => {
      assembleAnswer = async () => json({ data: { ...DRAFT, missingRate: [{ ...THEIRS, isApproved: true }] } });
      await openAndAssemble();
      expect(await screen.findByTestId('invoices-left-out-set-rate-te-2')).toBeInTheDocument();
      expect(screen.queryByTestId('invoices-left-out-rate-rights')).toBeNull();
    });

    it('an administrator is told nothing about rights', async () => {
      await openAndAssemble();
      await screen.findByTestId('invoices-left-out');
      expect(screen.queryByTestId('invoices-left-out-rate-rights')).toBeNull();
    });
  });

  describe('when nothing could be assembled', () => {
    const refuse = (code: string, details: unknown) => async () => json({ error: 'No hourly rate', code, details }, false, 409);

    it('lists the entries in the open form, and forgets them when another organization is chosen', async () => {
      assembleAnswer = refuse('ALL_MISSING_RATE', { missingRate: [MINE] });
      await openAndAssemble();
      expect(await screen.findByTestId('invoices-assemble-missing-rate-te-1')).toHaveTextContent('Printer repair');
      expect(screen.getByTestId('invoices-assemble-submit')).toBeEnabled();
      expect(screen.queryByTestId('invoices-left-out')).toBeNull();
      fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-2' } });
      expect(screen.queryByTestId('invoices-assemble-missing-rate-te-1')).toBeNull();
    });

    it('lists them beside the other currencies too', async () => {
      assembleAnswer = refuse('ALL_BLOCKED_BY_CURRENCY', { blockedByCurrency: [{ currencyCode: 'CAD', count: 1, amount: '5.00' }], missingRate: [MINE] });
      await openAndAssemble();
      expect(await screen.findByTestId('invoices-assemble-in-CAD')).toBeInTheDocument();
      expect(screen.getByTestId('invoices-assemble-missing-rate-te-1')).toBeInTheDocument();
    });
  });

  describe('older, waiting and running work', () => {
    const none = { count: 0, entries: [] };
    const entry = (id: string, more = {}) => ({ timeEntryId: id, ticketId: 't-9', description: `Work ${id}`, day: '2026-06-03', hours: '2.00', ...more });
    const leftOut = {
      older: { count: 3, entries: [entry('te-5', { technicianId: 'tech-me' }), entry('te-6')] },
      waiting: { count: 1, entries: [] },
      running: none,
    };

    it('is counted and named, and the draft is not opened over it', async () => {
      assembleAnswer = async () => json({ data: { ...DRAFT, missingRate: [], leftOut } });
      await openAndAssemble();
      const older = await screen.findByTestId('invoices-left-out-older');
      expect(screen.getByRole('dialog')).toHaveAccessibleName('4 time entries are not on the draft');
      expect(older).toHaveTextContent('3 time entries are older than the chosen period. To bill them, assemble an invoice for their dates.');
      expect(older).toHaveTextContent('1 more time entry is not listed here.');
      expect(screen.getByTestId('invoices-left-out-older-open-te-5')).toHaveAttribute('href', '/timesheet#week=2026-06-01&tech=tech-me&entry=te-5');
      expect(screen.getByTestId('invoices-left-out-older-open-te-6')).toHaveAttribute('href', expect.stringContaining('t-9'));
      expect(screen.getByTestId('invoices-left-out-waiting')).toHaveTextContent("1 time entry is waiting for the customer's approval.");
      expect(screen.queryByTestId('invoices-left-out-running')).toBeNull();
      // No word about rates when no rate is missing.
      expect(screen.queryByTestId('invoices-left-out-missing-rate')).toBeNull();
      expect(navigateTo).not.toHaveBeenCalled();
      expect(screen.getByTestId('invoices-left-out-open-draft')).toHaveAttribute('href', '/billing/invoices/inv-9');
    });

    it('is named in the form when nothing could be invoiced, until the period is another one', async () => {
      assembleAnswer = async () => json({ error: 'No work', code: 'NOTHING_TO_INVOICE', details: { leftOut } }, false, 409);
      await openAndAssemble();
      expect(await screen.findByTestId('invoices-assemble-older')).toHaveTextContent('Work te-5');
      fireEvent.change(screen.getByTestId('invoices-assemble-from'), { target: { value: '2026-01-01' } });
      expect(screen.queryByTestId('invoices-assemble-older')).toBeNull();
    });
  });
});

describe('InvoicesPage — work that is on a draft already', () => {
  const draft = (id: string) => ({ id, createdAt: '2026-06-03T12:00:00Z', currencyCode: 'JPY', total: '1200.00' });
  const ask = (ids: string[], seen: string) => json({ error: 'x', code: 'WORK_ON_DRAFT', details: { onDrafts: { drafts: ids.map(draft), hidden: 0, shared: 1, of: 1, seen } } }, false, 409);
  const sent = () => assembleCalls().map(([, init]) => JSON.parse(String((init as RequestInit).body)));

  it('asks, and "Make another one" repeats the same request with the drafts that were shown', async () => {
    assembleAnswer = async () => ask(['inv-d1'], 'a'.repeat(64));
    await openAndAssemble();
    const dialog = await screen.findByTestId('work-on-draft');
    expect(dialog).toHaveTextContent(/This work is on a draft of .*2026.* already\. Open it\?/);
    expect(dialog).toHaveTextContent('¥1,200');
    expect(within(dialog).getByTestId('work-on-draft-open')).toHaveAttribute('href', '/billing/invoices/inv-d1');
    expect(showToast).not.toHaveBeenCalled();
    assembleAnswer = async () => json({ data: { ...DRAFT, missingRate: [] } });
    fireEvent.click(screen.getByTestId('work-on-draft-make-another'));
    fireEvent.click(screen.getByTestId('work-on-draft-make-another'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-9'));
    const [first, second] = sent();
    expect(assembleCalls()).toHaveLength(2);
    expect(first.draftsSeen).toBe('none');
    expect(second).toEqual({ ...first, draftsSeen: 'a'.repeat(64) });
  });

  it('Cancel goes back to the form, and a new press asks anew', async () => {
    assembleAnswer = async () => ask(['inv-d1'], 'a'.repeat(64));
    await openAndAssemble();
    await screen.findByTestId('work-on-draft');
    fireEvent.click(screen.getAllByText('Cancel').at(-1)!);
    expect(screen.queryByTestId('work-on-draft')).toBeNull();
    fireEvent.click(screen.getByTestId('invoices-assemble-submit'));
    await screen.findByTestId('work-on-draft');
    expect(sent().map((b) => b.draftsSeen)).toEqual(['none', 'none']);
  });

  it('says it in words, without a question, when the dialog was closed before the answer', async () => {
    let answer!: (r: Response) => void;
    assembleAnswer = () => new Promise((resolve) => { answer = resolve; });
    await openAndAssemble();
    await waitFor(() => expect(assembleCalls()).toHaveLength(1));
    fireEvent.click(screen.getByText('Cancel'));
    await act(async () => { answer(ask(['inv-d1'], 'a'.repeat(64))); });
    expect(screen.queryByTestId('work-on-draft')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: 'No invoice was created: this work is on a draft already.' }));
  });
});

describe('InvoicesPage — the site of a new invoice', () => {
  it('is named as the site on the invoice, with "No site" as the empty choice', async () => {
    render(<InvoicesPage />);
    fireEvent.click(await screen.findByTestId('invoices-assemble-open'));
    await waitFor(() => expect(within(screen.getByTestId('invoices-assemble-org')).getByText('Acme Corp')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('invoices-assemble-org'), { target: { value: 'org-1' } });
    const site = await screen.findByLabelText('Site on the invoice');
    expect(within(site).getByRole('option', { name: 'No site' })).toHaveValue('');
  });
});
