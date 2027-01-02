import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays } from '@/lib/__tests__/windowAsks';
import { QuoteOrderTrackingDialog } from './QuoteOrderTracking';

const api = vi.hoisted(() => ({ createQuoteOrder: vi.fn(), updateQuoteOrderLine: vi.fn() }));
vi.mock('../../../lib/api/quotes', () => api);
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));

const onClose = vi.fn();
const win = { named: "Mark items ordered", onClose, cancel: () => screen.getByTestId('quote-order-tracking-cancel') };
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
beforeEach(() => {
  onClose.mockClear();
  render(<QuoteOrderTrackingDialog open quoteId="q-1" onClose={onClose}
    candidates={[{ lineId: 'l-1', title: 'Laptop', remainder: '2.00', procurementSource: 'td_synnex' }]} />);
});

it('asks before a typed order is lost, not for the quantities and the vendor it filled in', async () => {
  expectClosesFreely(win);
  type('quote-order-tracking-order-ref', 'PO-9');
  await expectAsks(win);
});

it('compares the quantity as a number: stepped up and down again it is not changed', () => {
  type('quote-order-tracking-qty-l-1', '3');
  type('quote-order-tracking-qty-l-1', '2');
  expectClosesFreely(win);
});

it('asks for an emptied quantity', async () => {
  type('quote-order-tracking-qty-l-1', '');
  await expectAsks(win);
});

it('asks for a changed quantity', async () => {
  type('quote-order-tracking-qty-l-1', '1');
  await expectAsks(win);
});

it('stays while the order is sent, and keeps the text after a refusal', async () => {
  let answer!: (r: Response) => void;
  api.createQuoteOrder.mockReturnValue(new Promise((r) => { answer = r; }));
  type('quote-order-tracking-notes', 'Two boxes');
  fireEvent.click(screen.getByTestId('quote-order-tracking-submit'));
  expectStays(win);
  await act(async () => { answer({ ok: false, status: 500, json: async () => ({ error: 'no' }) } as Response); });
  expect(screen.getByTestId('quote-order-tracking-notes')).toHaveValue('Two boxes');
  await expectAsks(win);
});
