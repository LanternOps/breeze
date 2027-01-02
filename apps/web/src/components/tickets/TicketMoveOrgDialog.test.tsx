import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ loginPathWithNext: () => '/login' }));

import TicketMoveOrgDialog from './TicketMoveOrgDialog';
import { makeTicketDetail } from './ticketRecordTestHelpers';

const orgs = [{ id: 'org-1', name: 'Contoso' }, { id: 'org-2', name: 'Fabrikam' }];
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const onClose = vi.fn();
const onMoved = vi.fn();

function open() {
  render(<TicketMoveOrgDialog open onClose={onClose} ticket={makeTicketDetail()} orgs={orgs as never} onMoved={onMoved} />);
  fireEvent.change(screen.getByTestId('ticket-workbench-move-org-select'), { target: { value: 'org-2' } });
}
beforeEach(() => vi.clearAllMocks());

describe('TicketMoveOrgDialog (F9)', () => {
  it('says that the ticket moved and where to; two quick presses move it once', async () => {
    fetchWithAuth.mockResolvedValue(res({ data: {} }));
    open();
    act(() => { const b = screen.getByTestId('ticket-workbench-move-org-confirm'); b.click(); b.click(); });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Ticket moved to Fabrikam' }));
    expect(fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(onMoved).toHaveBeenCalledTimes(1);
  });

  it('a refusal says no such thing and keeps the choice', async () => {
    fetchWithAuth.mockResolvedValue(res({ error: 'Target organization is not available' }, 400));
    open();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Target organization is not available' })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onMoved).not.toHaveBeenCalled();
    expect(screen.getByTestId('ticket-workbench-move-org-select')).toHaveValue('org-2');
  });

  it('without an answer the result is not known, and the ticket is read again', async () => {
    fetchWithAuth.mockRejectedValue(new TypeError('Failed to fetch'));
    open();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));
    await waitFor(() => expect(onMoved).toHaveBeenCalledTimes(1));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') }));
  });

  it('a page of some gateway with status 200 is no answer', async () => {
    fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => { throw new SyntaxError('<html>'); } });
    open();
    fireEvent.click(screen.getByTestId('ticket-workbench-move-org-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning' })));
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});

it('says below the choice that the organizations are read, in a region that was there before', () => {
  fetchWithAuth.mockResolvedValue(res({ data: [] }));
  const dialog = (reading: boolean) => <TicketMoveOrgDialog open onClose={onClose} ticket={makeTicketDetail()} orgs={[]} reading={reading} onMoved={onMoved} />;
  const { rerender } = render(dialog(false));
  const region = screen.getByTestId('ticket-workbench-move-org-reading');
  expect(region).toHaveAttribute('role', 'status');
  expect(region).toBeEmptyDOMElement();
  rerender(dialog(true));
  expect(screen.getByTestId('ticket-workbench-move-org-reading')).toBe(region);
  expect(region).toHaveTextContent('Loading…');
});

describe('what a move takes from the ticket', () => {
  const show = (draftCount?: number) => render(
    <TicketMoveOrgDialog open onClose={onClose} ticket={{ ...makeTicketDetail(), deviceId: null, requesterContactId: null } as never} orgs={orgs as never} draftCount={draftCount} onMoved={onMoved} />,
  );

  it('names drafts of the assistant that were not sent, also when nothing else is lost', async () => {
    fetchWithAuth.mockResolvedValue(res({ data: [] }));
    show(2);
    await waitFor(() => expect(screen.queryByTestId('ticket-move-loses-links')).toBeNull());
    expect(screen.getByTestId('ticket-move-loses-drafts')).toHaveTextContent('Drafts discarded: 2');
    expect(screen.getByTestId('ticket-workbench-move-org-select')).toHaveAccessibleDescription(/Drafts discarded: 2/);
  });

  it('announces what comes later: the region stands there while it is empty', async () => {
    fetchWithAuth.mockResolvedValue(res({ data: [] }));
    const ticket = { ...makeTicketDetail(), deviceId: null, requesterContactId: null } as never;
    const dialog = (draftCount: number) => (
      <TicketMoveOrgDialog open onClose={onClose} ticket={ticket} orgs={orgs as never} draftCount={draftCount} onMoved={onMoved} />
    );
    const view = render(dialog(0));
    await waitFor(() => expect(screen.queryByTestId('ticket-move-loses')).toBeNull());
    const region = screen.getByTestId('ticket-move-loses-status');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    view.rerender(dialog(2));
    await waitFor(() => expect(region).toHaveTextContent('Drafts discarded: 2'));
    expect(screen.getByTestId('ticket-move-loses-status')).toBe(region);
  });

  it('says nothing when there is nothing to lose', async () => {
    fetchWithAuth.mockResolvedValue(res({ data: [] }));
    show(0);
    await waitFor(() => expect(screen.queryByTestId('ticket-move-loses')).toBeNull());
  });
});
