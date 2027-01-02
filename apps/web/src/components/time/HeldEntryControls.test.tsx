import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let canManageBilling = true;
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ can: () => canManageBilling }) }));
const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import { AwaitingApprovalChip, WriteOffHeldButton } from './HeldEntryControls';
import { TIMER_CHANGED_EVENT, broadcastBillingChanged } from '../../lib/timerActions';
import { CHIP_TONE } from '../shared/chipTones';

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;
const summaryOf = (...requests: Array<[id: string, status: string]>) =>
  answer(200, { data: { requests: requests.map(([id, status]) => ({ id, status })) } });
const reads = () => fetchWithAuth.mock.calls.filter(([url]) => String(url).endsWith('/approval-summary')).length;

const entry = (over: Record<string, unknown> = {}) => ({ id: 'te-1', ticketId: 'tk-1', approvalRequestId: 'rq-1', ...over });
const button = (id = 'te-1') => screen.queryByTestId(`time-entry-write-off-${id}`);
/** The read is answered and drawn. */
const settled = () => act(async () => { await new Promise((done) => setTimeout(done, 5)); });

/** Time goes on for what asks the clock; the timers of the test run as they do. */
let later = 0;
const realNow = Date.now.bind(Date);
const HALF_A_MINUTE = 30_000;

beforeEach(() => {
  canManageBilling = true;
  fetchWithAuth.mockReset();
  later = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + later);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('WriteOffHeldButton', () => {
  it.each(['denied', 'expired', 'cancelled'])('is offered once the request is %s', async (status) => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-other', 'pending'], ['rq-1', status]));
    render(<WriteOffHeldButton entry={entry()} />);
    expect(await screen.findByTestId('time-entry-write-off-te-1')).toBeInTheDocument();
  });

  it('is not offered while the customer has not answered, nor before that is known', async () => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'pending'], ['rq-old', 'denied']));
    render(<WriteOffHeldButton entry={entry()} />);
    expect(button()).toBeNull();
    await settled();
    expect(reads()).toBe(1);
    expect(button()).toBeNull();
  });

  it('appears when the request ends while the page is open, and goes when it is asked again', async () => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'pending']));
    const { rerender } = render(<WriteOffHeldButton entry={entry()} />);
    await settled();
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    act(() => broadcastBillingChanged());
    expect(await screen.findByTestId('time-entry-write-off-te-1')).toBeInTheDocument();
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied'], ['rq-2', 'pending']));
    rerender(<WriteOffHeldButton entry={entry({ approvalRequestId: 'rq-2' })} />);
    await settled();
    expect(button()).toBeNull();
  });

  it('drops an answer that arrives after a newer one', async () => {
    const resolvers: Array<(res: Response) => void> = [];
    fetchWithAuth.mockImplementation(() => new Promise((resolve) => { resolvers.push(resolve); }));
    render(<WriteOffHeldButton entry={entry()} />);
    await settled();
    act(() => broadcastBillingChanged());
    await waitFor(() => expect(resolvers).toHaveLength(2));
    await act(async () => { resolvers[1]!(summaryOf(['rq-1', 'pending'])); });
    await act(async () => { resolvers[0]!(summaryOf(['rq-1', 'denied'])); });
    await settled();
    expect(button()).toBeNull();
  });

  // The server decides in any case, and its refusal has its own message.
  it.each([
    ['a failed read', () => Promise.reject(new Error('offline'))],
    ['a server error', () => Promise.resolve(answer(500, {}))],
    ['a refused read', () => Promise.resolve(answer(403, {}))],
    ['a request that is not in the answer', () => Promise.resolve(summaryOf(['rq-9', 'pending']))],
  ])('stays offered after %s', async (_name, read) => {
    fetchWithAuth.mockImplementation(read);
    render(<WriteOffHeldButton entry={entry()} />);
    expect(await screen.findByTestId('time-entry-write-off-te-1')).toBeInTheDocument();
  });

  it('is offered without a read when the entry does not name its request', () => {
    render(<WriteOffHeldButton entry={entry({ approvalRequestId: undefined })} />);
    expect(button()).toBeInTheDocument();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('reads a ticket once for all of its held entries', async () => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied'], ['rq-2', 'pending']));
    render(<>
      <WriteOffHeldButton entry={entry()} />
      <WriteOffHeldButton entry={entry({ id: 'te-2' })} />
      <WriteOffHeldButton entry={entry({ id: 'te-3', approvalRequestId: 'rq-2' })} />
    </>);
    await screen.findByTestId('time-entry-write-off-te-1');
    expect(button('te-2')).toBeInTheDocument();
    expect(button('te-3')).toBeNull();
    expect(reads()).toBe(1);
  });

  it('draws nothing without time_entries:manage_billing', async () => {
    canManageBilling = false;
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    render(<WriteOffHeldButton entry={entry()} />);
    await settled();
    expect(button()).toBeNull();
  });

  it('sends one write for two clicks on the confirmation', async () => {
    let done: (res: Response) => void = () => {};
    fetchWithAuth.mockImplementation((url: string) => String(url).endsWith('/approval-summary')
      ? Promise.resolve(summaryOf(['rq-1', 'denied']))
      : new Promise((resolve) => { done = resolve; }));
    const onDone = vi.fn();
    render(<WriteOffHeldButton entry={entry()} onDone={onDone} />);
    fireEvent.click(await screen.findByTestId('time-entry-write-off-te-1'));
    const confirm = screen.getByTestId('time-entry-write-off-confirm-te-1');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await act(async () => { done(answer(200, { data: {} })); });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(fetchWithAuth.mock.calls.filter(([url]) => String(url).endsWith('/write-off-held'))).toHaveLength(1);
  });
});

describe('AwaitingApprovalChip', () => {
  const chip = (id = 'te-1') => screen.getByTestId(`time-entry-awaiting-approval-${id}`);
  const waits = (id?: string) => {
    expect(chip(id)).toHaveTextContent('Awaiting customer approval');
    expect(chip(id)).toHaveClass(...CHIP_TONE.warning.split(' '));
  };

  it.each([
    ['denied', 'Not approved'],
    ['expired', 'Approval expired'],
    ['cancelled', 'Request cancelled'],
  ])('says in a neutral colour that the request is %s', async (status, words) => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-other', 'pending'], ['rq-1', status]));
    render(<AwaitingApprovalChip entry={entry()} />);
    waits();
    await waitFor(() => expect(chip()).toHaveTextContent(words));
    expect(chip()).toHaveClass(...CHIP_TONE.neutral.split(' '));
    expect(chip()).not.toHaveClass('text-warning-ink');
  });

  it.each([
    ['the request is open', () => Promise.resolve(summaryOf(['rq-1', 'pending']))],
    ['the request is not in the answer', () => Promise.resolve(summaryOf(['rq-9', 'denied']))],
    ['the status is one it does not know', () => Promise.resolve(summaryOf(['rq-1', 'approved']))],
    ['the read fails', () => Promise.reject(new Error('offline'))],
    ['the read is refused', () => Promise.resolve(answer(403, {}))],
  ])('keeps its text when %s', async (_name, read) => {
    fetchWithAuth.mockImplementation(read);
    render(<AwaitingApprovalChip entry={entry()} />);
    await settled();
    expect(reads()).toBe(1);
    waits();
  });

  it('keeps its text, without a read, when the entry does not name its request', async () => {
    render(<AwaitingApprovalChip entry={entry({ approvalRequestId: undefined })} />);
    await settled();
    waits();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('is for everybody, also without time_entries:manage_billing', async () => {
    canManageBilling = false;
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    render(<><AwaitingApprovalChip entry={entry()} /><WriteOffHeldButton entry={entry()} /></>);
    await waitFor(() => expect(chip()).toHaveTextContent('Not approved'));
    expect(button()).toBeNull();
  });

  it('shares one read with Write off, also when billing changes, and follows the answer', async () => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'pending']));
    render(<><AwaitingApprovalChip entry={entry()} /><WriteOffHeldButton entry={entry()} /></>);
    await settled();
    expect(reads()).toBe(1);
    waits();
    expect(button()).toBeNull();
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    act(() => broadcastBillingChanged());
    await waitFor(() => expect(chip()).toHaveTextContent('Not approved'));
    expect(button()).toBeInTheDocument();
    expect(reads()).toBe(2);
    // A read that fails says nothing new.
    fetchWithAuth.mockRejectedValue(new Error('offline'));
    act(() => broadcastBillingChanged());
    await settled();
    expect(chip()).toHaveTextContent('Not approved');
  });

  it('shares it also when the permissions arrive after the rows', async () => {
    canManageBilling = false;
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    const both = () => <><AwaitingApprovalChip entry={entry()} /><WriteOffHeldButton entry={entry()} /></>;
    const { rerender } = render(both());
    await waitFor(() => expect(chip()).toHaveTextContent('Not approved'));
    canManageBilling = true;
    rerender(both());
    expect(await screen.findByTestId('time-entry-write-off-te-1')).toBeInTheDocument();
    expect(reads()).toBe(1);
  });

  it('reads again when a timer starts or stops, as the approvals beside it do', async () => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'pending']));
    render(<AwaitingApprovalChip entry={entry()} />);
    await settled();
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    act(() => { window.dispatchEvent(new CustomEvent(TIMER_CHANGED_EVENT)); });
    await waitFor(() => expect(chip()).toHaveTextContent('Not approved'));
  });

  it('reads again when the person comes back to the window: once for the ticket, and Write off is there', async () => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'pending']));
    render(<>
      <AwaitingApprovalChip entry={entry()} /><WriteOffHeldButton entry={entry()} />
      <AwaitingApprovalChip entry={entry({ id: 'te-2' })} /><WriteOffHeldButton entry={entry({ id: 'te-2' })} />
    </>);
    await settled();
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    later += HALF_A_MINUTE;
    // The browser says it twice, and not in the same moment.
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(chip()).toHaveTextContent('Not approved'));
    expect(chip('te-2')).toHaveTextContent('Not approved');
    expect(button()).toBeInTheDocument();
    expect(button('te-2')).toBeInTheDocument();
    expect(reads()).toBe(2);
    // A read that fails takes nothing away.
    fetchWithAuth.mockRejectedValue(new Error('offline'));
    later += HALF_A_MINUTE;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await settled();
    expect(reads()).toBe(3);
    expect(chip()).toHaveTextContent('Not approved');
    expect(button()).toBeInTheDocument();
  });

  it.each([
    ['an answer', () => Promise.resolve(summaryOf(['rq-1', 'pending']))],
    ['a refusal', () => Promise.resolve(answer(403, {}))],
  ])('asks nothing when the person is back within half a minute of %s', async (_name, read) => {
    fetchWithAuth.mockImplementation(read);
    render(<AwaitingApprovalChip entry={entry()} />);
    await settled();
    later += HALF_A_MINUTE - 5_000;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await settled();
    expect(reads()).toBe(1);
    later += 5_000;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await settled();
    expect(reads()).toBe(2);
  });

  it.each([
    ['no answer', () => Promise.reject(new Error('offline'))],
    ['a server error', () => Promise.resolve(answer(500, {}))],
  ])('asks at once when the read before ended with %s', async (_name, read) => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'pending']));
    render(<AwaitingApprovalChip entry={entry()} />);
    await settled();
    fetchWithAuth.mockImplementation(read);
    act(() => broadcastBillingChanged());
    await settled();
    expect(reads()).toBe(2);
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(chip()).toHaveTextContent('Not approved'));
  });

  it('asks anew for another request: what the old one said is not for it', async () => {
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied']));
    const { rerender } = render(<AwaitingApprovalChip entry={entry()} />);
    await waitFor(() => expect(chip()).toHaveTextContent('Not approved'));
    fetchWithAuth.mockResolvedValue(summaryOf(['rq-1', 'denied'], ['rq-2', 'pending']));
    rerender(<AwaitingApprovalChip entry={entry({ approvalRequestId: 'rq-2' })} />);
    waits();
    await settled();
    waits();
  });
});
