import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: () => true }),
}));
const fetchWithAuth = vi.fn();
const authToken = vi.hoisted(() => ({ value: null as string | null }));
const tokenFor = (scope: string) => `h.${btoa(JSON.stringify({ scope }))}.s`;
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  useAuthStore: Object.assign(
    (sel: (s: unknown) => unknown) => sel({ tokens: authToken.value ? { accessToken: authToken.value } : null }),
    { getState: () => ({ tokens: authToken.value ? { accessToken: authToken.value } : null }) },
  ),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import TicketApprovalRail from './TicketApprovalRail';
import { AwaitingApprovalChip } from '../time/HeldEntryControls';
import { notifyApprovalChanged, type ApprovalSummary } from '../../lib/ticketApproval';

const eff = <T,>(value: T) => ({ value, source: 'org' as const });
const summary: ApprovalSummary = {
  policy: {
    enabled: eff(true), budgetTrigger: eff(true), afterHoursTrigger: eff(true),
    enforcement: eff<'soft' | 'hard'>('soft'), requestTtlHours: eff(72),
  },
  budget: { minutes: 120, amount: null, currency: null },
  consumed: { minutes: 90, amount: null },
  held: { minutes: 0, amount: null, entryCount: 0, unpricedEntryCount: 0 },
  approvedExtensions: { minutes: 0, amount: null },
  ceiling: { minutes: 120, amount: null },
  requests: [],
};
const okRes = () => ({ ok: true, status: 200, json: async () => ({ data: summary }) }) as Response;
const failRes = (status: number) => ({ ok: false, status, json: async () => ({}) }) as Response;

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  fetchWithAuth.mockReset();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe('TicketApprovalRail load states', () => {
  it('shows the error row with Retry on a 500, even with no previous summary', async () => {
    fetchWithAuth.mockResolvedValue(failRes(500));
    render(<TicketApprovalRail ticketId="tk-1" />);
    expect(await screen.findByTestId('ticket-approval-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-approval-retry')).toBeInTheDocument();
    expect(warn).toHaveBeenCalled();
  });

  it('Retry reloads and replaces the error row with the cards', async () => {
    fetchWithAuth.mockResolvedValueOnce(failRes(500)).mockResolvedValue(okRes());
    render(<TicketApprovalRail ticketId="tk-1" />);
    fireEvent.click(await screen.findByTestId('ticket-approval-retry'));
    await waitFor(() => expect(screen.queryByTestId('ticket-approval-load-error')).toBeNull());
    expect(screen.getByTestId('ticket-budget-ceiling')).toBeInTheDocument();
  });

  it.each([403, 404])('renders nothing on a %i (approvals not applicable)', async (status) => {
    fetchWithAuth.mockResolvedValue(failRes(status));
    const { container } = render(<TicketApprovalRail ticketId="tk-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(container.innerHTML).toBe('');
    expect(screen.queryByTestId('ticket-approval-load-error')).toBeNull();
  });

  it('keeps the cards on screen when a background reload fails', async () => {
    fetchWithAuth.mockResolvedValueOnce(okRes()).mockResolvedValue(failRes(500));
    render(<TicketApprovalRail ticketId="tk-1" />);
    await screen.findByTestId('ticket-budget-ceiling');
    act(() => notifyApprovalChanged());
    expect(await screen.findByTestId('ticket-approval-load-error')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-budget-ceiling')).toBeInTheDocument();
  });

  // #10073: on a merged tombstone the budget PATCH and the request POST 409.
  it('read-only shows the budget but no save or request controls', async () => {
    fetchWithAuth.mockResolvedValue(okRes());
    render(<TicketApprovalRail ticketId="tk-1" readOnly />);
    expect(await screen.findByTestId('ticket-budget-ceiling')).toBeInTheDocument();
    expect(screen.getByTestId('ticket-budget-hours')).toHaveAttribute('readonly');
    expect(screen.getByTestId('ticket-budget-amount')).toHaveAttribute('readonly');
    expect(screen.queryByTestId('ticket-budget-save')).toBeNull();
    expect(screen.queryByTestId('ticket-budget-request-toggle')).toBeNull();
  });
});

describe('TicketApprovalRail scope gating (#13578)', () => {
  afterEach(() => { authToken.value = null; });

  it('organization scope: no summary request, renders nothing, reports unavailable', async () => {
    authToken.value = tokenFor('organization');
    const onAvailabilityChange = vi.fn();
    const { container } = render(<TicketApprovalRail ticketId="tk-1" onAvailabilityChange={onAvailabilityChange} />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
    expect(onAvailabilityChange).toHaveBeenLastCalledWith({ available: false, pending: 0 });
  });

  it('partner scope: still requests the approval summary', async () => {
    authToken.value = tokenFor('partner');
    fetchWithAuth.mockResolvedValue(okRes());
    render(<TicketApprovalRail ticketId="tk-1" />);
    await waitFor(() => expect(fetchWithAuth).toHaveBeenCalledWith('/tickets/tk-1/approval-summary'));
  });
});

describe('TicketApprovalRail when the person comes back to the window', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  // The reads of one tick are shared: the last one must not answer the next test.
  afterEach(async () => { await act(async () => { await new Promise((done) => setTimeout(done, 5)); }); vi.useRealTimers(); });
  /** The clock goes on, and the reads of this moment end. */
  const later = (seconds: number) => act(async () => {
    await new Promise((done) => setTimeout(done, 5));
    vi.setSystemTime(Date.now() + seconds * 1000);
  });
  const back = () => act(async () => { window.dispatchEvent(new Event('focus')); });
  const withMinutes = (minutes: number) =>
    ({ ok: true, status: 200, json: async () => ({ data: { ...summary, ceiling: { minutes, amount: null } } }) }) as Response;
  const ceiling = () => screen.getByTestId('ticket-budget-ceiling');

  it('asks nothing within half a minute of the last answer, and at once when there was none', async () => {
    fetchWithAuth.mockResolvedValue(withMinutes(120));
    render(<TicketApprovalRail ticketId="tk-1" />);
    await screen.findByTestId('ticket-budget-ceiling');
    await later(10);
    await back();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    await later(20);
    await back();
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    // A change reads at once. Its read fails: the next return does not wait.
    fetchWithAuth.mockResolvedValue(failRes(500));
    await act(async () => { notifyApprovalChanged(); });
    expect(fetchWithAuth).toHaveBeenCalledTimes(3);
    await later(1);
    await back();
    expect(fetchWithAuth).toHaveBeenCalledTimes(4);
  });

  it('a refusal is an answer: a ticket without approvals is not asked at every return', async () => {
    fetchWithAuth.mockResolvedValue(failRes(404));
    render(<TicketApprovalRail ticketId="tk-1" />);
    await later(5);
    await back();
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('reads the approvals again, in one request with the held time of the ticket', async () => {
    fetchWithAuth.mockResolvedValue(withMinutes(120));
    render(<><TicketApprovalRail ticketId="tk-1" /><AwaitingApprovalChip entry={{ id: 'te-1', ticketId: 'tk-1', approvalRequestId: 'rq-1' }} /></>);
    const before = (await screen.findByTestId('ticket-budget-ceiling')).textContent;
    await later(31);
    fetchWithAuth.mockClear();
    fetchWithAuth.mockResolvedValue(withMinutes(600));
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await back();
    await waitFor(() => expect(ceiling().textContent).not.toBe(before));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a read from before the return: its answer can be old', async () => {
    fetchWithAuth.mockResolvedValue(withMinutes(120));
    render(<TicketApprovalRail ticketId="tk-1" />);
    await screen.findByTestId('ticket-budget-ceiling');
    await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
    fetchWithAuth.mockClear();
    const answers: Array<(res: Response) => void> = [];
    fetchWithAuth.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    act(() => notifyApprovalChanged());
    await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    await back();
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    await act(async () => { answers.forEach((answer) => answer(okRes())); await new Promise((done) => setTimeout(done, 5)); });
  });

  it('says nothing when that read fails: nobody asked for it', async () => {
    fetchWithAuth.mockResolvedValue(okRes());
    render(<TicketApprovalRail ticketId="tk-1" />);
    await screen.findByTestId('ticket-budget-ceiling');
    await later(31);
    fetchWithAuth.mockClear();
    fetchWithAuth.mockResolvedValue(failRes(500));
    await back();
    await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('ticket-approval-load-error')).toBeNull();
    expect(ceiling()).toBeInTheDocument();
  });

  it('drops an answer that arrives after a newer one', async () => {
    fetchWithAuth.mockResolvedValue(withMinutes(120));
    render(<TicketApprovalRail ticketId="tk-1" />);
    await screen.findByTestId('ticket-budget-ceiling');
    await later(31);
    const answers: Array<(res: Response) => void> = [];
    fetchWithAuth.mockImplementation(() => new Promise((resolve) => { answers.push(resolve); }));
    await back();
    await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
    act(() => notifyApprovalChanged());
    await waitFor(() => expect(answers).toHaveLength(2));
    await act(async () => { answers[1]!(withMinutes(600)); });
    const newest = ceiling().textContent;
    await act(async () => { answers[0]!(withMinutes(60)); });
    expect(ceiling().textContent).toBe(newest);
  });
});
