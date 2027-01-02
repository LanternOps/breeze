import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import AcceptOnBehalfDialog from './AcceptOnBehalfDialog';
import DeclineOnBehalfDialog from './DeclineOnBehalfDialog';
import type { Quote } from './quoteTypes';

const api = vi.hoisted(() => ({ acceptQuoteOnBehalf: vi.fn(), declineQuoteOnBehalf: vi.fn(), uploadQuoteAcceptanceEvidence: vi.fn(), QUOTE_ACCEPTANCE_EVIDENCE_MAX_BYTES: 1000 }));
vi.mock('../../../lib/api/quotes', () => api);
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const quote = { id: 'q-1', orgId: 'org-1', status: 'sent', currencyCode: 'USD', oneTimeTotal: '5.00', dueOnAcceptanceTotal: '5.00', billToName: 'Acme' } as unknown as Quote;
const cancel = () => screen.getByRole('button', { name: 'Cancel' });
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const res = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const onClose = vi.fn();
beforeEach(() => vi.clearAllMocks());

describe('accept for the customer', () => {
  const onAccepted = vi.fn();
  const show = (recipients = ['ap@example.com'], open = true) => (
    <AcceptOnBehalfDialog open={open} onClose={onClose} quote={quote} lines={[]} recipients={recipients} onAccepted={onAccepted} />
  );
  const win = { named: "Record the customer's acceptance", onClose, cancel };

  it('asks before the typed evidence is lost, not for the address it filled in', async () => {
    const view = render(show());
    // The quote was read again, with another recipient, behind the open window.
    view.rerender(show(['new@example.com']));
    expectClosesFreely(win);
    type('accept-on-behalf-reference', 'PO 4711');
    await expectAsks(win);
    view.rerender(show(['ap@example.com'], false));
    expect(pageAsks()).toBe(false);
  });

  it('a chosen file counts as well', async () => {
    render(show());
    fireEvent.change(screen.getByTestId('accept-on-behalf-evidence'), { target: { files: [new File(['x'], 'po.pdf')] } });
    await expectAsks(win);
  });

  it('stays on the way and after a refusal; once it is recorded, nothing asks', async () => {
    let answer!: (r: Response) => void;
    api.acceptQuoteOnBehalf.mockImplementation(() => new Promise((r) => { answer = r; }));
    onAccepted.mockImplementation(() => { expect(pageAsks()).toBe(false); });
    render(show());
    type('accept-on-behalf-reference', 'PO 4711');
    type('accept-on-behalf-signer-name', 'Dana Buyer');
    fireEvent.click(screen.getByTestId('accept-on-behalf-submit'));
    expectStays(win);
    await act(async () => { answer(res({ error: 'no' }, 500)); });
    expect(screen.getByTestId('accept-on-behalf-reference')).toHaveValue('PO 4711');
    expect(pageAsks()).toBe(true);
    fireEvent.click(screen.getByTestId('accept-on-behalf-submit'));
    await act(async () => { answer(res({ data: { invoiceId: 'i1', invoiceNumber: 'INV-1' } })); });
    expect(onAccepted).toHaveBeenCalledTimes(1);
  });
});

describe('decline for the customer', () => {
  const win = { named: "Record the customer's decline", onClose, cancel };
  it('asks before the typed reason is lost, and stays on the way', async () => {
    api.declineQuoteOnBehalf.mockReturnValue(new Promise(() => {}));
    render(<DeclineOnBehalfDialog open onClose={onClose} quote={quote} onDeclined={() => {}} />);
    expectClosesFreely(win);
    type('decline-on-behalf-reason', 'Chose another provider.');
    await expectAsks(win);
    onClose.mockClear();
    type('decline-on-behalf-reference', 'Call');
    fireEvent.click(screen.getByTestId('decline-on-behalf-submit'));
    expectStays(win);
  });
});
