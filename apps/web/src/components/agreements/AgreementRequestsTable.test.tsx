import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

const api = vi.hoisted(() => ({
  listAgreementRequests: vi.fn(),
  getAgreementRequestLink: vi.fn(),
  voidAgreementRequest: vi.fn(),
  deleteAgreementRequest: vi.fn(),
  remindAgreementRequest: vi.fn(),
}));
vi.mock('../../lib/api/agreementRequests', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../lib/api/agreementRequests')>();
  return { ...orig, ...api };
});

import { useAuthStore } from '../../stores/auth';
import { rowAction, rowOffers } from '@/__tests__/listRowKit';
import AgreementRequestsTable from './AgreementRequestsTable';
import { leavingAsks } from '@/__tests__/leavingAsks';

const perms = {
  set granted(grants: Set<string>) {
    const permissions = [...grants].map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] }));
    useAuthStore.setState({ user: { permissions } as never, preferencesUnread: false });
  },
};
/** The rows of the table; the phone cards beside it hold the same requests. */
const requestRows = async () => (await screen.findAllByTestId('agreement-request-row'))
  .map((cell) => cell.closest('tr')).filter((tr) => tr !== null);
const idOf = (tr: HTMLElement) => within(tr).getByTestId('agreement-request-row').getAttribute('data-request-id');
const rowOf = async (id: string) => (await requestRows()).find((tr) => idOf(tr) === id)!;
const press = async (id: string, label: string) => fireEvent.click(rowAction(await rowOf(id), label));

const resp = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: 'x', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1', orgId: 'org-1', status: 'sent', templateId: 't1', templateVersionId: 'v1', contractId: null,
  label: 'Renewal 2027', coverMessage: null, variableValues: {}, expiresAt: '2026-12-01T00:00:00Z',
  sentAt: '2026-11-01T00:00:00Z', firstViewedAt: null, signedAt: null, declinedAt: null, voidedAt: null,
  expiredAt: null, declineReason: null, voidReason: null, reminderCount: 0, createdAt: '2026-11-01T00:00:00Z',
  templateName: 'MSA', templateVersionNumber: 3, signedAgreementId: null, recipients: ['a@acme.test'], ...over,
});

describe('AgreementRequestsTable', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, '', '/agreements/signed');
    perms.granted = new Set(['agreements:read', 'agreements:write', 'agreements:send']);
    api.listAgreementRequests.mockResolvedValue(resp({ data: [row()] }));
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
  });

  it('loads the bucket with the locked filters and renders template, label, org and localized status', async () => {
    render(<AgreementRequestsTable bucket="pending" lockedContractId="ct-1" orgNames={{ 'org-1': 'Acme' }} />);
    const rows = await requestRows();
    expect(api.listAgreementRequests).toHaveBeenCalledWith({ status: 'pending', orgId: undefined, contractId: 'ct-1' });
    expect(idOf(rows[0]!)).toBe('r1');
    expect(within(rows[0]!).getByText(/MSA/)).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Renewal 2027')).toBeInTheDocument();
    // A contract is of one organization: its list needs no column for it.
    expect(within(rows[0]!).queryByText('Acme')).toBeNull();
    expect(within(rows[0]!).getByTestId('agreement-request-status')).toHaveTextContent('Awaiting signature');
  });

  it('names the organization while several are in view', async () => {
    render(<AgreementRequestsTable bucket="pending" orgNames={{ 'org-1': 'Acme' }} />);
    expect(within(await rowOf('r1')).getByText('Acme')).toBeInTheDocument();
  });

  it('hides the organization column when the org is locked', async () => {
    render(<AgreementRequestsTable bucket="pending" lockedOrgId="org-1" orgNames={{}} />);
    await requestRows();
    expect(screen.queryByText('Organization')).not.toBeInTheDocument();
  });

  it('copy link fetches the link and writes it to the clipboard', async () => {
    api.getAgreementRequestLink.mockResolvedValue(resp({ data: { link: 'https://app.test/sign/abc', reissued: false } }));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Copy link');
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('https://app.test/sign/abc'));
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Signing link copied' }));
  });

  it('copy link toasts an error (never silent) when the link request fails', async () => {
    api.getAgreementRequestLink.mockResolvedValue(resp({ error: 'Not sent' }, 409));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Copy link');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();
  });

  it('copy link toasts an error when the clipboard write is refused', async () => {
    api.getAgreementRequestLink.mockResolvedValue(resp({ data: { link: 'https://x/y', reissued: true } }));
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('denied'));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Copy link');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
  });

  it('void opens a confirm dialog, posts the reason and reloads', async () => {
    api.voidAgreementRequest.mockResolvedValue(resp({ data: row({ status: 'voided' }) }));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Void');
    await screen.findByTestId('agreement-request-void-dialog');
    fireEvent.change(screen.getByTestId('agreement-request-void-reason'), { target: { value: 'Wrong template' } });
    expect(leavingAsks()).toBe(true);
    fireEvent.click(await screen.findByTestId('agreement-request-void-confirm'));
    await waitFor(() => expect(api.voidAgreementRequest).toHaveBeenCalledWith('r1', 'Wrong template'));
    await waitFor(() => expect(api.listAgreementRequests).toHaveBeenCalledTimes(2));
    expect(leavingAsks()).toBe(false);
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('draft rows offer Delete draft (not copy link / void) and delete via the API', async () => {
    api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ status: 'draft', sentAt: null })] }));
    api.deleteAgreementRequest.mockResolvedValue(resp({ data: { id: 'r1' } }));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    expect(rowOffers(await rowOf('r1'))).toEqual(['Delete draft']);
    await press('r1', 'Delete draft');
    fireEvent.click(await screen.findByTestId('agreement-request-delete-confirm'));
    await waitFor(() => expect(api.deleteAgreementRequest).toHaveBeenCalledWith('r1'));
    await waitFor(() => expect(api.listAgreementRequests).toHaveBeenCalledTimes(2));
  });

  it('gates actions on permissions: delete draft needs write, copy/void need send', async () => {
    perms.granted = new Set(['agreements:read']);
    api.listAgreementRequests.mockResolvedValue(resp({ data: [row(), row({ id: 'r2', status: 'draft' })] }));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    expect((await requestRows()).map(rowOffers)).toEqual([[], []]);
  });

  describe('Remind (#9075 W3b)', () => {
    it('is offered on sent and viewed rows only, behind agreements:send', async () => {
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row(), row({ id: 'r2', status: 'viewed' }), row({ id: 'r3', status: 'draft' })] }));
      const { unmount } = render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      const reminded = async () => (await requestRows()).filter((tr) => rowOffers(tr).includes('Remind')).map(idOf);
      expect(await reminded()).toEqual(['r1', 'r2']);
      unmount();

      perms.granted = new Set(['agreements:read', 'agreements:write']);
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      expect(await reminded()).toEqual([]);
    });

    it('posts the reminder, toasts the recipient count and reloads the list', async () => {
      api.remindAgreementRequest.mockResolvedValue(resp({ data: { request: row({ reminderCount: 1 }), emailed: true, recipients: ['a@acme.test', 'b@acme.test'] } }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', 'Remind');
      fireEvent.click(await screen.findByTestId('agreement-request-remind-confirm'));
      await waitFor(() => expect(api.remindAgreementRequest).toHaveBeenCalledWith('r1'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Reminder sent to 2 recipients' })));
      await waitFor(() => expect(api.listAgreementRequests).toHaveBeenCalledTimes(2));
    });

    it('a committed reminder whose email failed is a warning naming the fallback, never a success', async () => {
      api.remindAgreementRequest.mockResolvedValue(resp({ data: { request: row(), emailed: false, emailReason: 'send_failed', recipients: ['a@acme.test'] } }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', 'Remind');
      fireEvent.click(await screen.findByTestId('agreement-request-remind-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning', message: expect.stringContaining('email failed to deliver'),
      })));
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    });

    it('an unknown emailReason from a newer API falls back to the generic failure copy (no missing key)', async () => {
      api.remindAgreementRequest.mockResolvedValue(resp({ data: { request: row(), emailed: false, emailReason: 'something_new', recipients: [] } }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', 'Remind');
      fireEvent.click(await screen.findByTestId('agreement-request-remind-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'warning', message: expect.stringContaining('email failed to deliver'),
      })));
    });

    it('a refused reminder (e.g. already signed) toasts an error and does not reload', async () => {
      api.remindAgreementRequest.mockResolvedValue(resp({ error: 'This agreement is already signed' }, 409));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', 'Remind');
      fireEvent.click(await screen.findByTestId('agreement-request-remind-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(api.listAgreementRequests).toHaveBeenCalledTimes(1);
    });

    it('disables the button while a reminder is in flight (a double-click mails once)', async () => {
      let release: (r: Response) => void = () => {};
      api.remindAgreementRequest.mockImplementation(() => new Promise<Response>((r) => { release = r; }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      const btn = rowAction(await rowOf('r1'), 'Remind');
      fireEvent.click(btn);
      fireEvent.click(await screen.findByTestId('agreement-request-remind-confirm'));
      await waitFor(() => expect(btn).toHaveAttribute('aria-disabled', 'true'));
      fireEvent.click(btn);
      expect(api.remindAgreementRequest).toHaveBeenCalledTimes(1);
      release(resp({ data: { request: row(), emailed: true, recipients: ['a@acme.test'] } }));
      await waitFor(() => expect(btn).not.toHaveAttribute('aria-disabled', 'true'));
    });

    it('shows how many times a request has been reminded', async () => {
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ reminderCount: 3 })] }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      expect(within(await rowOf('r1')).getByTestId('agreement-request-reminded')).toHaveTextContent('Reminded 3 times');
    });
  });

  it('closed rows have no actions and show the decline / void reason', async () => {
    api.listAgreementRequests.mockResolvedValue(resp({
      data: [row({ id: 'c1', status: 'declined', declineReason: 'Too expensive' }), row({ id: 'c2', status: 'voided', voidReason: 'Wrong org' })],
    }));
    render(<AgreementRequestsTable bucket="closed" orgNames={{}} />);
    const rows = await requestRows();
    expect(rows[0]!).toHaveTextContent('Declined: Too expensive');
    expect(rows[1]!).toHaveTextContent('Voided: Wrong org');
    expect(rows.map(rowOffers)).toEqual([[], []]);
  });

  it('shows a per-view empty state and a load error', async () => {
    api.listAgreementRequests.mockResolvedValue(resp({ data: [] }));
    const { unmount } = render(<AgreementRequestsTable bucket="closed" orgNames={{}} />);
    expect(await screen.findByTestId('agreement-requests-empty')).toHaveTextContent(/No declined, voided or expired/);
    unmount();
    api.listAgreementRequests.mockResolvedValue(resp({ error: 'boom' }, 500));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    expect(await screen.findByTestId('agreement-requests-state-error')).toBeInTheDocument();
  });
  it('clipboard failure shows a clipboardError toast that includes the signing link', async () => {
    api.getAgreementRequestLink.mockResolvedValue(resp({ data: { link: 'https://app.test/sign/xyz', reissued: false } }));
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('denied'));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Copy link');
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: expect.stringContaining('https://app.test/sign/xyz'),
    })));
  });

  it('a failed void keeps the dialog open and the typed reason, and does not reload', async () => {
    api.voidAgreementRequest.mockResolvedValue(resp({ error: 'Already signed' }, 409));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Void');
    await screen.findByTestId('agreement-request-void-dialog');
    fireEvent.change(screen.getByTestId('agreement-request-void-reason'), { target: { value: 'Wrong template' } });
    fireEvent.click(await screen.findByTestId('agreement-request-void-confirm'));
    await waitFor(() => expect(api.voidAgreementRequest).toHaveBeenCalled());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    await waitFor(() => expect(screen.getByTestId('agreement-request-void-confirm')).toBeEnabled());
    expect(screen.getByTestId('agreement-request-void-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('agreement-request-void-reason')).toHaveValue('Wrong template');
    expect(api.listAgreementRequests).toHaveBeenCalledTimes(1);
  });

  it('reloads the table when it is not known whether the draft was deleted', async () => {
    api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ status: 'draft', sentAt: null })] }));
    api.deleteAgreementRequest.mockResolvedValue(resp({ error: 'Internal Server Error' }, 500));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Delete draft');
    fireEvent.click(await screen.findByTestId('agreement-request-delete-confirm'));
    await waitFor(() => expect(api.listAgreementRequests).toHaveBeenCalledTimes(2));
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it('a refused draft delete does not reload the table', async () => {
    api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ status: 'draft', sentAt: null })] }));
    api.deleteAgreementRequest.mockResolvedValue(resp({ error: 'nope', code: 'DELETE_REFUSED' }, 500));
    render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    await press('r1', 'Delete draft');
    fireEvent.click(await screen.findByTestId('agreement-request-delete-confirm'));
    await waitFor(() => expect(api.deleteAgreementRequest).toHaveBeenCalled());
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(api.listAgreementRequests).toHaveBeenCalledTimes(1);
  });

  it('ignores a superseded slow response: the later load rows win', async () => {
    let releaseFirst: (r: Response) => void = () => {};
    api.listAgreementRequests
      .mockImplementationOnce(() => new Promise<Response>((r) => { releaseFirst = r; }))
      .mockResolvedValueOnce(resp({ data: [row({ id: 'closed-1', status: 'voided', voidReason: 'x' })] }));
    const { rerender } = render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
    rerender(<AgreementRequestsTable bucket="closed" orgNames={{}} />);
    await waitFor(async () => expect((await requestRows()).map(idOf)).toEqual(['closed-1']));
    releaseFirst(resp({ data: [row({ id: 'pending-1' })] }));
    await new Promise((r) => setTimeout(r, 20));
    expect((await requestRows()).map(idOf)).toEqual(['closed-1']);
  });

  describe('questions before a draft is deleted or people are mailed (F5, F6)', () => {
    const draft = (over: Record<string, unknown> = {}) => row({ status: 'draft', sentAt: null, ...over });

    it('names the draft that would be deleted, and deletes nothing before the answer', async () => {
      api.listAgreementRequests.mockResolvedValue(resp({ data: [draft()] }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{ 'org-1': 'Acme' }} />);
      await press('r1', 'Delete draft');
      const question = await screen.findByTestId('agreement-request-delete-question');
      expect(question).toHaveTextContent(/MSA/);
      expect(question).toHaveTextContent('Renewal 2027');
      expect(question).toHaveTextContent('Acme');
      expect(question).toHaveTextContent(/cannot be undone/i);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(api.deleteAgreementRequest).not.toHaveBeenCalled();
    });

    it('names every recipient of a reminder, also those the row leaves out', async () => {
      const people = ['a@acme.test', 'b@acme.test', 'c@acme.test', 'd@acme.test'];
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ recipients: people })] }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', 'Remind');
      const question = await screen.findByTestId('agreement-request-remind-question');
      for (const p of people) expect(question).toHaveTextContent(p);
      expect(question).toHaveTextContent(/MSA/);
      expect(api.remindAgreementRequest).not.toHaveBeenCalled();
    });

    it('sends one request for two quick presses', async () => {
      api.remindAgreementRequest.mockResolvedValue(resp({ data: { request: row(), emailed: true, recipients: ['a@acme.test'] } }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', 'Remind');
      const confirm = await screen.findByTestId('agreement-request-remind-confirm');
      act(() => { confirm.click(); confirm.click(); });
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      expect(api.remindAgreementRequest.mock.calls).toEqual([['r1']]);
    });

    it('reminds the request that the question named, also when the list was read again in another order', async () => {
      const r2 = row({ id: 'r2', label: 'Second', recipients: ['b@acme.test'] });
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row(), r2] }));
      api.remindAgreementRequest.mockResolvedValue(resp({ data: { request: r2, emailed: true, recipients: ['b@acme.test'] } }));
      const { rerender } = render(<AgreementRequestsTable bucket="pending" orgNames={{}} reloadKey={0} />);
      await press('r2', 'Remind');
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ id: 'r3' }), r2, row()] }));
      rerender(<AgreementRequestsTable bucket="pending" orgNames={{}} reloadKey={1} />);
      await waitFor(async () => expect(await rowOf('r3')).toBeDefined());
      const question = screen.getByTestId('agreement-request-remind-question');
      expect(question).toHaveTextContent('b@acme.test');
      expect(question).not.toHaveTextContent('a@acme.test');
      fireEvent.click(await screen.findByTestId('agreement-request-remind-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      expect(api.remindAgreementRequest.mock.calls).toEqual([['r2']]);
    });

    it('closes the question when the request is no longer one that can be reminded', async () => {
      const { rerender } = render(<AgreementRequestsTable bucket="pending" orgNames={{}} reloadKey={0} />);
      await press('r1', 'Remind');
      await screen.findByTestId('agreement-request-remind-question');
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ id: 'r2' })] }));
      rerender(<AgreementRequestsTable bucket="pending" orgNames={{}} reloadKey={1} />);
      await waitFor(async () => expect(await rowOf('r2')).toBeDefined());
      expect(screen.queryByTestId('agreement-request-remind-question')).toBeNull();
      expect(api.remindAgreementRequest).not.toHaveBeenCalled();
    });

    it.each([
      ['remind', row(), 'remindAgreementRequest'],
      ['delete', draft(), 'deleteAgreementRequest'],
    ] as const)('says that the result of %s is not known when no answer came, reads again, and does not repeat it', async (action, data, call) => {
      api.listAgreementRequests.mockResolvedValue(resp({ data: [data] }));
      api[call].mockRejectedValue(new TypeError('Failed to fetch'));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', action === 'remind' ? 'Remind' : 'Delete draft');
      fireEvent.click(await screen.findByTestId(`agreement-request-${action}-confirm`));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringMatching(/not known/i) })));
      expect(showToast).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(api.listAgreementRequests).toHaveBeenCalledTimes(2));
      expect(api[call]).toHaveBeenCalledTimes(1);
      expect(screen.queryByTestId(`agreement-request-${action}-question`)).toBeNull();
    });
  });

  describe('as a shared list', () => {
    const nda = row({ id: 'r2', templateName: 'NDA', label: null, sentAt: '2026-10-01T00:00:00Z', recipients: ['zoe@acme.test'] });
    const ids = async () => (await requestRows()).map(idOf);
    beforeEach(() => { api.listAgreementRequests.mockResolvedValue(resp({ data: [row(), nda] })); });

    it('sorts all requests, and searches them by template, label and organization, not by who gets them', async () => {
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      expect(await ids()).toEqual(['r1', 'r2']);
      fireEvent.click(screen.getByRole('button', { name: /^Sort by Sent/ }));
      expect(await ids()).toEqual(['r2', 'r1']);
      expect(window.location.hash).toBe('#sort=sent.asc');
      const search = screen.getByTestId('agreement-requests-filter-search');
      fireEvent.change(search, { target: { value: 'renewal' } });
      expect(await ids()).toEqual(['r1']);
      fireEvent.change(search, { target: { value: 'zoe' } });
      expect(await screen.findByTestId('agreement-requests-state-no-match')).toBeInTheDocument();
    });

    it('keeps the rows and an open question while it reads again', async () => {
      const { rerender } = render(<AgreementRequestsTable bucket="pending" orgNames={{}} reloadKey={0} />);
      await press('r2', 'Remind');
      api.listAgreementRequests.mockImplementation(() => new Promise<Response>(() => {}));
      rerender(<AgreementRequestsTable bucket="pending" orgNames={{}} reloadKey={1} />);
      await waitFor(() => expect(api.listAgreementRequests).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId('agreement-request-remind-question')).toHaveTextContent('NDA');
      expect(await ids()).toEqual(['r1', 'r2']);
    });

    it('a request that was reminded is not reminded again before the list shows the reminder', async () => {
      api.remindAgreementRequest.mockResolvedValue(resp({ data: { request: row(), emailed: true, recipients: ['a@acme.test'] } }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await requestRows();
      let answer: (r: Response) => void = () => {};
      api.listAgreementRequests.mockImplementation(() => new Promise<Response>((r) => { answer = r; }));
      await press('r1', 'Remind');
      fireEvent.click(await screen.findByTestId('agreement-request-remind-confirm'));
      await waitFor(() => expect(api.listAgreementRequests).toHaveBeenCalledTimes(2));
      const remind = rowAction(await rowOf('r1'), 'Remind');
      expect(remind).toHaveAttribute('aria-disabled', 'true');
      await act(async () => answer(resp({ data: [row({ reminderCount: 1 }), nda] })));
      expect(rowAction(await rowOf('r1'), 'Remind')).not.toHaveAttribute('aria-disabled', 'true');
      expect(await rowOf('r1')).toHaveTextContent('Reminded 1 time');
    });

    it('names the request that would be voided, and asks before Escape drops the typed reason', async () => {
      render(<AgreementRequestsTable bucket="pending" orgNames={{ 'org-1': 'Acme' }} />);
      await press('r1', 'Void');
      expect(await screen.findByTestId('agreement-request-void-name')).toHaveTextContent('MSA — v3Renewal 2027 · Acme');
      fireEvent.change(screen.getByTestId('agreement-request-void-reason'), { target: { value: 'Wrong template' } });
      fireEvent.keyDown(screen.getByRole('dialog', { name: 'Void this agreement request?' }), { key: 'Escape' });
      expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('agreement-request-void-reason')).toHaveValue('Wrong template');
      expect(api.voidAgreementRequest).not.toHaveBeenCalled();
    });

    it.each([
      [['a@example.com'], ['a@example.com']],
      [['a@example.com', 'b@example.com', 'c@example.com'], ['a@example.com', 'b@example.com', 'c@example.com']],
      [['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com'], ['a@example.com', 'b@example.com', 'c@example.com', '+2 more']],
      [[], []],
    ])('names the recipients %j of the request that would be voided', async (recipients, named) => {
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ recipients })] }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      await press('r1', 'Void');
      const question = await screen.findByTestId('agreement-request-void-dialog');
      expect(within(question).queryAllByRole('listitem').map((li) => li.textContent)).toEqual(named);
      expect(within(question).queryAllByRole('list')).toHaveLength(named.length > 0 ? 1 : 0);
      // The focus starts in the field for the reason, past them.
      for (const name of named) expect(screen.getByRole('dialog')).toHaveAccessibleDescription(expect.stringContaining(name));
    });

    it('keeps each address of a row on one line of its own, whole as its title while it is cut', async () => {
      const long = 'accounts.receivable.department@example.com';
      api.listAgreementRequests.mockResolvedValue(resp({ data: [row({ recipients: [long, 'b@example.com', 'c@example.com'] })] }));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      const address = within(await rowOf('r1')).getByText(long);
      expect(address).toHaveClass('truncate');
      // jsdom has no layout: this one does not fit.
      Object.defineProperty(address, 'scrollWidth', { value: 300 });
      Object.defineProperty(address, 'clientWidth', { value: 200 });
      fireEvent.pointerEnter(address);
      expect(address).toHaveAttribute('title', long);
      const other = within(await rowOf('r1')).getByText('b@example.com');
      fireEvent.pointerEnter(other);
      expect(other).not.toHaveAttribute('title');
      expect(await rowOf('r1')).toHaveTextContent('+1 more');
    });

    it('asks the same when "Cancel" would drop the typed reason', async () => {
      render(<AgreementRequestsTable bucket="pending" orgNames={{ 'org-1': 'Acme' }} />);
      await press('r1', 'Void');
      fireEvent.change(await screen.findByTestId('agreement-request-void-reason'), { target: { value: 'Wrong template' } });
      fireEvent.click(within(screen.getByTestId('agreement-request-void-dialog')).getByRole('button', { name: 'Cancel' }));
      expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('agreement-request-void-reason')).toHaveValue('Wrong template');
    });

    it('says that the requests could not be read, and Retry reads them', async () => {
      api.listAgreementRequests.mockResolvedValueOnce(resp({}, 500));
      render(<AgreementRequestsTable bucket="pending" orgNames={{}} />);
      fireEvent.click(await screen.findByTestId('agreement-requests-state-retry'));
      expect(await ids()).toEqual(['r1', 'r2']);
    });
  });
});
