// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const approveApproval = vi.fn();
const denyApproval = vi.fn();
vi.mock('@/lib/api', () => ({
  portalApi: {
    approveApproval: (...a: unknown[]) => approveApproval(...a),
    denyApproval: (...a: unknown[]) => denyApproval(...a),
  },
}));

import { ApprovalDecisionPanel } from './ApprovalDecisionPanel';
import type { PortalApproval } from '@/lib/api';

const make = (over: Partial<PortalApproval> = {}): PortalApproval => ({
  id: 'r1',
  ticketId: 't1',
  ticketNumber: 'T-1042',
  ticketSubject: 'Server migration',
  trigger: 'budget',
  status: 'pending',
  revision: 4,
  requestedAt: '2026-10-10T10:00:00.000Z',
  expiresAt: '2099-10-20T10:00:00.000Z',
  decidedAt: null,
  decisionOrigin: null,
  message: 'We need more time to finish the cutover.',
  ask: { minutes: 150, amount: null, currencyCode: null, coverageStartsAt: null, coverageEndsAt: null },
  snapshot: { budgetMinutes: 600, consumedMinutes: 585, budgetAmount: null, consumedAmount: null },
  role: 'approver',
  canDecide: true,
  ...over,
});

const ok = (status: 'approved' | 'denied', stillHeldEntryCount = 0) => ({
  statusCode: 200,
  data: { data: { status, releasedEntryCount: 2, stillHeldEntryCount } },
});
const fail = (statusCode: number, code: string, error = 'nope') => ({ statusCode, code, error });

beforeEach(() => {
  approveApproval.mockReset();
  denyApproval.mockReset();
});
afterEach(cleanup);

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const typeName = (value = 'Pat Doe') =>
  fireEvent.change(screen.getByLabelText('Type your full name'), { target: { value } });

describe('ApprovalDecisionPanel — content', () => {
  it('shows the ask, snapshot and staff message', () => {
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    expect(screen.getByText('Approve up to 2 h 30 m more on ticket #T-1042')).toBeTruthy();
    expect(screen.getByText('Budget 10 h, used 9 h 45 m')).toBeTruthy();
    expect(screen.getByText('We need more time to finish the cutover.')).toBeTruthy();
  });
});

describe('ApprovalDecisionPanel — deciding', () => {
  it('disables Approve and Decline until a name is typed', () => {
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
    const decline = screen.getByRole('button', { name: 'Decline' }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(decline.disabled).toBe(true);
    typeName('   ');
    expect(approve.disabled).toBe(true);
    typeName();
    expect(approve.disabled).toBe(false);
    expect(decline.disabled).toBe(false);
  });

  it('approves with the rendered revision, trimmed name and optional note', async () => {
    approveApproval.mockResolvedValue(ok('approved'));
    const onChanged = vi.fn();
    render(<ApprovalDecisionPanel approval={make()} onChanged={onChanged} />);
    typeName('  Pat Doe ');
    fireEvent.change(screen.getByLabelText(/Note/), { target: { value: 'Go ahead' } });
    press('Approve');
    press('Yes, approve');
    await waitFor(() => expect(approveApproval).toHaveBeenCalledTimes(1));
    expect(approveApproval).toHaveBeenCalledWith('r1', { revision: 4, signerName: 'Pat Doe', note: 'Go ahead' });
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(denyApproval).not.toHaveBeenCalled();
  });

  it('omits note when blank', async () => {
    approveApproval.mockResolvedValue(ok('approved'));
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    press('Yes, approve');
    await waitFor(() => expect(approveApproval).toHaveBeenCalled());
    expect(approveApproval.mock.calls[0][1]).toEqual({ revision: 4, signerName: 'Pat Doe' });
  });

  it('denies through denyApproval', async () => {
    denyApproval.mockResolvedValue(ok('denied'));
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Decline');
    press('Yes, decline');
    await waitFor(() => expect(denyApproval).toHaveBeenCalledWith('r1', { revision: 4, signerName: 'Pat Doe' }));
    expect(approveApproval).not.toHaveBeenCalled();
  });
});

describe('ApprovalDecisionPanel — the second look', () => {
  const money = { minutes: 150, amount: '250.00', currencyCode: 'USD', coverageStartsAt: null, coverageEndsAt: null };
  const noMoney = { ...money, amount: null, currencyCode: null };

  it('sends nothing on the first press and repeats the work and the amount', () => {
    render(<ApprovalDecisionPanel approval={make({ ask: money })} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    expect(approveApproval).not.toHaveBeenCalled();
    const text = screen.getByTestId('approval-confirm').textContent ?? '';
    expect(text).toContain('Approve this work?');
    expect(text).toContain('up to 2 h 30 m ($250.00) more on ticket #T-1042');
    expect(text).toContain('Pat Doe');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
  });

  it('starts on the way back, and going back keeps what was typed', () => {
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Decline');
    expect(screen.getByTestId('approval-confirm').textContent).toContain('Decline this request?The request was: Approve up to');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Go back' }));
    press('Go back');
    expect(screen.queryByTestId('approval-confirm')).toBeNull();
    expect((screen.getByLabelText('Type your full name') as HTMLInputElement).value).toBe('Pat Doe');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Decline' }));
    expect(denyApproval).not.toHaveBeenCalled();
  });

  it('sends one decision for two presses', async () => {
    let arrive!: (v: unknown) => void;
    approveApproval.mockReturnValue(new Promise((r) => { arrive = r; }));
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    const yes = screen.getByRole('button', { name: 'Yes, approve' });
    fireEvent.click(yes);
    fireEvent.click(yes);
    arrive(ok('approved'));
    await screen.findByTestId('approval-outcome');
    expect(approveApproval).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['with an amount', money, 0, 'Thank you. Your approval is saved and your IT team can see it. Any cost appears on your invoice.'],
    ['without an amount', noMoney, 0, 'Thank you. Your approval is saved and your IT team can see it. Any cost appears on your invoice.'],
    ['when part of the work is held again', money, 1, 'Your approval is saved. Part of this work needs another approval. Any cost appears on your invoice.'],
  ])('says what happens now, %s', async (_name, ask, stillHeld, sentence) => {
    approveApproval.mockResolvedValue(ok('approved', stillHeld));
    render(<ApprovalDecisionPanel approval={make({ ask })} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    press('Yes, approve');
    const outcome = await screen.findByTestId('approval-outcome');
    expect(outcome.textContent).toBe(sentence);
    // Also when the list could not reload and still holds the pending request.
    expect(screen.queryByTestId('approval-deadline')).toBeNull();
    // The pressed button is gone; the focus goes to the answer, not to the page top.
    await waitFor(() => expect(document.activeElement?.contains(outcome)).toBe(true));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('does not speak of another approval after declining, where all the work stays held', async () => {
    denyApproval.mockResolvedValue(ok('denied', 2));
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Decline');
    press('Yes, decline');
    expect((await screen.findByTestId('approval-outcome')).textContent)
      .toBe('You declined this request. Your IT team can see your answer.');
  });

  it('asks again from the start when the request changed meanwhile', async () => {
    approveApproval.mockResolvedValue(fail(409, 'REQUEST_CHANGED'));
    const { rerender } = render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    rerender(<ApprovalDecisionPanel approval={make({ revision: 5 })} onChanged={vi.fn()} />);
    expect(screen.queryByTestId('approval-confirm')).toBeNull();
    press('Approve');
    press('Yes, approve');
    await screen.findByText('This request was updated, please review again');
    expect(screen.queryByTestId('approval-confirm')).toBeNull();
  });

  it('keeps the question open for another try after a plain failure', async () => {
    approveApproval.mockResolvedValueOnce({ error: 'Network error' }).mockResolvedValueOnce(ok('approved'));
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    press('Yes, approve');
    expect((await screen.findByRole('alert')).textContent).toBe('Network error');
    expect(document.activeElement).not.toBe(document.body);
    press('Yes, approve');
    expect(await screen.findByText(/Your approval is saved/)).toBeTruthy();
  });
});

describe('ApprovalDecisionPanel — until when', () => {
  const TUESDAY = '2026-10-20T10:00:00.000Z';
  const deadline = () => screen.queryByTestId('approval-deadline')?.textContent ?? null;
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    [new Date(2026, 9, 17, 23, 0), 'in 3 days'],
    [new Date(2026, 9, 19, 23, 0), 'tomorrow'],
    [new Date(2026, 9, 20, 1, 0), 'today'],
  ])('names the date and says it in words (%s)', (now, words) => {
    vi.setSystemTime(now);
    render(<ApprovalDecisionPanel approval={make({ expiresAt: new Date(2026, 9, 20, 10, 0).toISOString() })} onChanged={vi.fn()} />);
    expect(deadline()).toMatch(/^Please decide by Oct 20, 2026, 10:00 AM/);
    expect(deadline()).toContain(`(${words})`);
  });

  it('tells a reader who cannot decide without asking them to', () => {
    vi.setSystemTime(new Date('2026-10-18T10:00:00Z'));
    render(<ApprovalDecisionPanel approval={make({ expiresAt: TUESDAY, role: 'notify', canDecide: false })} onChanged={vi.fn()} />);
    expect(deadline()).toMatch(/^A decision is needed by Oct 20, 2026/);
  });

  it('says the time ran out instead of "no action needed"', () => {
    vi.setSystemTime(new Date('2026-10-21T10:00:00Z'));
    render(<ApprovalDecisionPanel approval={make({ expiresAt: TUESDAY, canDecide: false })} onChanged={vi.fn()} />);
    expect(deadline()).toBeNull();
    expect(screen.getByTestId('approval-status-text').textContent).toMatch(/has expired/);
  });

  it('leaves the last word to the server while the form is on screen', () => {
    vi.setSystemTime(new Date('2026-10-21T10:00:00Z'));
    render(<ApprovalDecisionPanel approval={make({ expiresAt: TUESDAY })} onChanged={vi.fn()} />);
    expect(deadline()).toMatch(/^The time to decide ran out on Oct 20, 2026/);
    expect(screen.getByTestId('approval-form')).toBeTruthy();
  });

  it('shows no deadline once decided, or when there is no usable date', () => {
    vi.setSystemTime(new Date('2026-10-18T10:00:00Z'));
    const { rerender } = render(<ApprovalDecisionPanel approval={make({ expiresAt: TUESDAY, status: 'approved', canDecide: false })} onChanged={vi.fn()} />);
    expect(deadline()).toBeNull();
    rerender(<ApprovalDecisionPanel approval={make({ expiresAt: '' })} onChanged={vi.fn()} />);
    expect(deadline()).toBeNull();
  });
});

describe('ApprovalDecisionPanel — errors', () => {
  it('REQUEST_CHANGED reloads the request and tells the customer to review again', async () => {
    approveApproval.mockResolvedValue(fail(409, 'REQUEST_CHANGED', 'Revision mismatch'));
    const onChanged = vi.fn();
    render(<ApprovalDecisionPanel approval={make()} onChanged={onChanged} />);
    typeName();
    press('Approve');
    press('Yes, approve');
    expect(await screen.findByText('This request was updated, please review again')).toBeTruthy();
    expect(onChanged).toHaveBeenCalled();
  });

  it('maps REQUEST_NOT_PENDING and REQUEST_EXPIRED', async () => {
    approveApproval.mockResolvedValueOnce(fail(409, 'REQUEST_NOT_PENDING'));
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    press('Yes, approve');
    expect(await screen.findByText('This request has already been decided, possibly by your earlier attempt. Check its status below.')).toBeTruthy();

    approveApproval.mockResolvedValueOnce(fail(409, 'REQUEST_EXPIRED'));
    press('Approve');
    press('Yes, approve');
    expect(await screen.findByText('This request has expired. Contact your service provider.')).toBeTruthy();
  });

  it('falls back to the API error text for other failures', async () => {
    approveApproval.mockResolvedValue(fail(403, 'NOT_AN_APPROVER', 'You cannot decide this'));
    render(<ApprovalDecisionPanel approval={make()} onChanged={vi.fn()} />);
    typeName();
    press('Approve');
    press('Yes, approve');
    expect(await screen.findByText('You cannot decide this')).toBeTruthy();
  });
});

describe('ApprovalDecisionPanel — read-only viewers', () => {
  it('notify-only viewer of a pending request sees status text and no form', () => {
    render(<ApprovalDecisionPanel approval={make({ role: 'notify', canDecide: false })} onChanged={vi.fn()} />);
    expect(screen.getByText('Waiting for your billing contact to decide')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByLabelText('Type your full name')).toBeNull();
  });

  it.each([
    ['approved', /approved/i],
    ['denied', /declined|denied/i],
    ['expired', /expired/i],
    ['cancelled', /cancelled/i],
  ] as const)('a %s request has no buttons or form', (status, text) => {
    render(<ApprovalDecisionPanel approval={make({ status, canDecide: false })} onChanged={vi.fn()} />);
    expect(screen.getByTestId('approval-status-text').textContent).toMatch(text);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByLabelText('Type your full name')).toBeNull();
  });
});
