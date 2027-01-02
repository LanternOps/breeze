import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { formatsIn } from '@/testUtils/formatsIn';
import { expectReady, expectWaiting, held } from '../../testUtils/waitingButton';

const fetchWithAuth = vi.fn();
const rights = vi.hoisted(() => ({ may: (_r: string, _a: string): boolean => true }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: (r: string, a: string) => rights.may(r, a) }) }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: { id: 'tech-me', permissions: [{ resource: '*', action: '*' }] }, tokens: null }), { getState: () => ({ tokens: null }) }),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

import TicketInvoiceAction from './TicketInvoiceAction';

const ok = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ data }) }) as Response;
const failed = (status: number, body: unknown = { error: 'x' }) => ({ ok: false, status, json: async () => body }) as Response;
const D1 = { id: 'inv-d1', createdAt: '2026-06-03T12:00:00Z', currencyCode: 'EUR', total: '150.00' };
const D2 = { id: 'inv-d2', createdAt: '2026-06-05T12:00:00Z', currencyCode: 'JPY', total: '1200.00' };
const onDraft = (drafts: unknown[], hidden: number, seen: string, shared = 2) =>
  failed(409, { error: 'on a draft', code: 'WORK_ON_DRAFT', details: { onDrafts: { drafts, hidden, shared, of: 2, seen } } });
const made = { invoice: { id: 'inv-new' }, blockedByCurrency: [], missingRate: [] };
const none = { count: 0, entries: [] };

let list: () => Response | Promise<Response>;
let post: () => Response | Promise<Response>;
const posts = () => fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST');
const sent = () => posts().map(([, init]) => JSON.parse(init.body));
const lists = () => fetchWithAuth.mock.calls.filter(([u]) => String(u).endsWith('/invoices'));
const show = () => render(<TicketInvoiceAction ticketId="tk-1" billingRead="read" />);
const press = () => fireEvent.click(screen.getByTestId('ticket-workbench-create-invoice'));

beforeEach(() => {
  vi.clearAllMocks();
  rights.may = () => true;
  list = () => ok([]);
  post = () => ok(made);
  fetchWithAuth.mockImplementation(async (_url: string, init?: RequestInit) => (init?.method === 'POST' ? post() : list()));
});

describe('the work is on a draft already', () => {
  it('asks with the date of the draft and a link to it, and makes nothing', async () => {
    post = () => onDraft([D1], 0, 'a'.repeat(64));
    show(); press();
    const dialog = await screen.findByTestId('work-on-draft');
    expect(sent()).toEqual([{ draftsSeen: 'none' }]);
    expect(dialog).toHaveTextContent(/This work is on a draft of .*2026.* already\. Open it\?/);
    expect(dialog).toHaveTextContent('€150.00');
    const open = within(dialog).getByTestId('work-on-draft-open');
    expect(open).toHaveTextContent('Open the draft');
    expect(open).toHaveAttribute('href', '/billing/invoices/inv-d1');
    expect(showToast).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
    // A second Enter must not make an invoice.
    expect(screen.getByText('Cancel')).toHaveFocus();
  });

  it('"Make another one" sends the drafts that were shown, once, and goes to the new draft', async () => {
    post = () => onDraft([D1], 0, 'a'.repeat(64));
    show(); press();
    const again = await screen.findByTestId('work-on-draft-make-another');
    post = () => ok(made);
    fireEvent.click(again); fireEvent.click(again);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-new'));
    expect(sent()).toEqual([{ draftsSeen: 'none' }, { draftsSeen: 'a'.repeat(64) }]);
    expect(screen.queryByTestId('work-on-draft')).toBeNull();
  });

  it('asks again when somebody else made a draft meanwhile', async () => {
    post = () => onDraft([D1], 0, 'a'.repeat(64));
    show(); press();
    const again = await screen.findByTestId('work-on-draft-make-another');
    post = () => onDraft([D2, D1], 1, 'b'.repeat(64));
    fireEvent.click(again);
    await waitFor(() => expect(screen.getByTestId('work-on-draft')).toHaveTextContent('This work is on 3 drafts already'));
    expect(screen.getByTestId('work-on-draft-open-inv-d2')).toHaveAttribute('href', '/billing/invoices/inv-d2');
    expect(screen.getByTestId('work-on-draft')).toHaveTextContent('¥1,200');
    expect(screen.getByTestId('work-on-draft')).toHaveTextContent('1 more draft holds this work, which you may not open.');
    post = () => ok(made);
    fireEvent.click(screen.getByTestId('work-on-draft-make-another'));
    await waitFor(() => expect(sent()[2]).toEqual({ draftsSeen: 'b'.repeat(64) }));
  });

  it.each([
    [[D1], 0, /^A draft of .*2026.* holds 1 of these 2 items already; the rest is on no draft\. Open it\?/],
    [[D1, D2], 0, /^2 drafts hold 1 of these 2 items already/],
    [[], 1, /^1 draft, which you may not open, holds 1 of these 2 items already; the rest is on no draft\./],
  ])('says it when only part of the work is on a draft (%#)', async (drafts, hidden, words) => {
    post = () => onDraft(drafts as unknown[], hidden as number, 'a'.repeat(64), 1);
    show(); press();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName('Part of this work is on a draft already');
    expect(within(dialog).getByText(words as RegExp)).toBeInTheDocument();
  });

  it('counts a draft that the person may not open, without a link', async () => {
    post = () => onDraft([], 1, 'c'.repeat(64));
    show(); press();
    const dialog = await screen.findByTestId('work-on-draft');
    expect(dialog).toHaveTextContent('This work is on 1 draft already, which you may not open.');
    expect(within(dialog).queryByRole('link')).toBeNull();
  });

  it('says it in words when the ticket has left the screen before the answer', async () => {
    let answer!: (r: Response) => void;
    post = () => new Promise((resolve) => { answer = resolve; });
    const { unmount } = show(); press();
    await waitFor(() => expect(posts()).toHaveLength(1));
    unmount();
    await act(async () => { answer(onDraft([D1], 0, 'a'.repeat(64))); });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'No invoice was created: this work is on a draft already.' }));
  });

  it.each([
    ['whole', {}, 'success', 'Draft invoice created'],
    ['missing some work', { leftOut: { older: none, waiting: none, running: { count: 1, entries: [] } } }, 'warning', /left out of it and is still unbilled/],
    ['missing a rate', { missingRate: [{ timeEntryId: 'te-1' }] }, 'warning', /left out of it and is still unbilled/],
  ])('a draft (%s) that is made after the ticket left the screen takes nobody away; its message opens it', async (_what, extra, type, message) => {
    let answer!: (r: Response) => void;
    post = () => new Promise((resolve) => { answer = resolve; });
    const { unmount } = show(); press();
    await waitFor(() => expect(posts()).toHaveLength(1));
    unmount();
    await act(async () => { answer(ok({ ...made, ...extra })); });
    expect(navigateTo).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    const toast = showToast.mock.calls[0]![0];
    expect(toast).toMatchObject({ type, message: expect.stringMatching(message), action: { label: 'Open the draft' } });
    toast.action.onClick();
    expect(navigateTo).toHaveBeenCalledWith('/billing/invoices/inv-new');
  });

  it('Cancel brings back what an earlier answer left out, with the way to its draft', async () => {
    post = () => ok({ ...made, blockedByCurrency: [{ currencyCode: 'EUR', count: 1, amount: '50.00' }] });
    show(); press();
    const assemble = await screen.findByTestId('ticket-assemble-in-EUR');
    post = () => onDraft([D1], 0, 'a'.repeat(64));
    fireEvent.click(assemble);
    await screen.findByTestId('work-on-draft');
    expect(screen.queryByTestId('ticket-invoice-blocked')).toBeNull(); // one question at a time
    fireEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(screen.queryByTestId('work-on-draft')).toBeNull());
    expect(screen.getByTestId('ticket-assemble-in-EUR')).toBeEnabled();
    expect(screen.getByTestId('ticket-invoice-open-draft')).toHaveAttribute('href', '/billing/invoices/inv-new');
  });

  it('a press that fails for another reason leaves what an earlier answer left out', async () => {
    post = () => ok({ ...made, blockedByCurrency: [{ currencyCode: 'EUR', count: 1, amount: '50.00' }] });
    show(); press();
    const assemble = await screen.findByTestId('ticket-assemble-in-EUR');
    post = () => failed(500);
    fireEvent.click(assemble);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(await screen.findByTestId('ticket-assemble-in-EUR')).toBeEnabled();
    expect(screen.getByTestId('ticket-invoice-open-draft')).toHaveAttribute('href', '/billing/invoices/inv-new');
  });

  it('closes the question when the second press fails for another reason', async () => {
    post = () => onDraft([D1], 0, 'a'.repeat(64));
    show(); press();
    const again = await screen.findByTestId('work-on-draft-make-another');
    post = () => failed(500);
    fireEvent.click(again);
    await waitFor(() => expect(screen.queryByTestId('work-on-draft')).toBeNull());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });
});

describe('the focus of a person at the keyboard', () => {
  const button = () => screen.getByTestId('ticket-workbench-create-invoice');

  it('stays on "Create invoice" while it sends, a second press sends nothing, and Cancel brings it back', async () => {
    const answer = held<Response>();
    post = () => answer.promise;
    show();
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    expectWaiting(button());
    await userEvent.keyboard('{Enter}');
    expect(posts()).toHaveLength(1);
    await act(async () => answer.answer(onDraft([D1], 0, 'a'.repeat(64))));
    await userEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(screen.queryByTestId('work-on-draft')).toBeNull());
    expectReady(button());
    expect(button()).toHaveFocus();
  });
});

describe('the invoices of the ticket', () => {
  const rows = [
    { id: 'inv-d1', invoiceNumber: null, status: 'draft', sentAt: null, createdAt: '2026-06-03T12:00:00Z', issueDate: null },
    { id: 'inv-7', invoiceNumber: 'INV-2026-0007', status: 'paid', sentAt: '2026-05-01T12:00:00Z', createdAt: '2026-04-30T12:00:00Z', issueDate: '2026-05-01' },
  ];

  it('are named with a link, their state and date', async () => {
    list = () => ok(rows);
    show();
    expect(await screen.findByTestId('ticket-invoice-link-inv-7')).toHaveAttribute('href', '/billing/invoices/inv-7');
    expect(screen.getByTestId('ticket-invoice-link-inv-7')).toHaveTextContent('INV-2026-0007');
    expect(screen.getByTestId('ticket-invoices')).toHaveTextContent(/Paid · .*2026/);
    expect(screen.getByTestId('ticket-invoice-link-inv-d1')).toHaveAttribute('href', '/billing/invoices/inv-d1');
  });

  it('have their day in the form of the time rows beside them', async () => {
    list = () => ok(rows);
    show();
    await screen.findByTestId('ticket-invoice-link-inv-7');
    const invoices = screen.getByTestId('ticket-invoices');
    expect(invoices).toHaveTextContent('Paid · May 1, 2026');
    expect(invoices).toHaveTextContent('Draft · Jun 3, 2026');
  });

  it('are not read for a person who may not read invoices', async () => {
    rights.may = (r, a) => !(r === 'invoices' && a === 'read');
    show();
    await act(async () => {});
    expect(lists()).toEqual([]);
  });

  it.each([404, 403])('say nothing after a %i', async (status) => {
    list = () => failed(status);
    show();
    await waitFor(() => expect(lists()).toHaveLength(1));
    await act(async () => {});
    expect(screen.queryByTestId('ticket-invoices')).toBeNull();
  });

  it('say that they could not be read, and Retry reads them', async () => {
    list = () => failed(500);
    show();
    const retry = await screen.findByTestId('ticket-invoices-retry');
    list = () => ok(rows);
    fireEvent.click(retry);
    expect(await screen.findByTestId('ticket-invoice-link-inv-7')).toBeInTheDocument();
    expect(screen.queryByTestId('ticket-invoices-failed')).toBeNull();
  });

  it('are read again after an invoice was made', async () => {
    post = () => ok({ ...made, missingRate: [], leftOut: { older: none, waiting: none, running: { count: 1, entries: [] } } });
    show();
    await waitFor(() => expect(lists()).toHaveLength(1));
    press();
    await waitFor(() => expect(lists().length).toBeGreaterThan(1));
  });
});

describe('work that the invoice left out', () => {
  const leftOut = {
    older: none,
    waiting: { count: 3, entries: [
      { timeEntryId: 'te-1', ticketId: 'tk-1', description: 'Printer repair', day: '2026-06-03', hours: '2.00', technicianId: 'tech-me' },
      { timeEntryId: 'te-2', ticketId: 'tk-1', description: 'Server move', day: '2026-06-04', hours: '1.50' },
    ] },
    running: { count: 1, entries: [] },
  };

  it('is counted and named, with a link where the person may open it, and the draft is one press away', async () => {
    post = () => ok({ ...made, leftOut });
    show(); press();
    const waiting = await screen.findByTestId('ticket-invoice-waiting');
    expect(waiting).toHaveTextContent("3 time entries are waiting for the customer's approval.");
    expect(waiting).toHaveTextContent('1 more time entry is not listed here.');
    expect(screen.getByTestId('ticket-invoice-waiting-open-te-1')).toHaveAttribute('href', '/timesheet#week=2026-06-01&tech=tech-me&entry=te-1');
    // That entry is on the ticket on screen.
    expect(screen.queryByTestId('ticket-invoice-waiting-open-te-2')).toBeNull();
    expect(screen.getByTestId('ticket-invoice-running')).toHaveTextContent('1 timer is still running.');
    expect(screen.queryByTestId('ticket-invoice-older')).toBeNull();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('Escape closes it, and the focus is on "Create invoice" again', async () => {
    post = () => ok({ ...made, leftOut });
    show();
    const button = screen.getByTestId('ticket-workbench-create-invoice');
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('ticket-invoice-blocked')).toBeNull());
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('is named when there was nothing to invoice', async () => {
    post = () => failed(409, { error: 'x', code: 'NOTHING_TO_INVOICE', details: { leftOut } });
    show(); press();
    expect(await screen.findByTestId('ticket-invoice-waiting')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('Nothing could be invoiced. The work below cannot be billed yet.');
  });
});

it.each([
  ['beside an invoice', () => ok({ ...made, heldForHourBlock: { count: 2, hours: 1.5 } })],
  ['when nothing else is there', () => failed(409, { error: 'nothing', code: 'NOTHING_TO_INVOICE', details: { heldForHourBlock: { count: 2, hours: 1.5 } } })],
])('writes the hours that wait for a block in the language of the person: %s', async (_when, answer) => {
  formatsIn('de-DE');
  post = answer;
  show(); press();
  await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringContaining('(1,5 hours)') }));
});
