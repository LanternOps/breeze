// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { portalApi } from '@/lib/api';
import InvoiceReturn from './InvoiceReturn';

vi.mock('@/lib/api', () => ({ portalApi: { settlePublicReturn: vi.fn() } }));
afterEach(() => { cleanup(); });
beforeEach(() => { vi.clearAllMocks(); });

const at = (query: string) => window.history.replaceState({}, '', `/invoice/return?${query}`);
const answer = (data: { settled: boolean; publicUrl: string | null }) =>
  vi.mocked(portalApi.settlePublicReturn).mockResolvedValue({ data: { data } } as never);

it('says the payment was received when it settled but the invoice link is not returned', async () => {
  at('session_id=cs_late');
  answer({ settled: true, publicUrl: null });
  render(<InvoiceReturn />);
  const message = await screen.findByTestId('invoice-return-paid');
  expect(message).toHaveTextContent('Payment received');
  expect(message).toHaveTextContent('link in your email');
  expect(screen.queryByText(/could not confirm/i)).toBeNull();
  expect(portalApi.settlePublicReturn).toHaveBeenCalledExactlyOnceWith('cs_late');
});

it('still says it could not confirm a payment that has not settled', async () => {
  at('session_id=cs_unpaid');
  answer({ settled: false, publicUrl: null });
  render(<InvoiceReturn />);
  expect(await screen.findByTestId('invoice-return-failed')).toHaveTextContent('We could not confirm this payment session');
  expect(screen.queryByTestId('invoice-return-paid')).toBeNull();
});

it('a cancelled return without a link points back to the email link', async () => {
  at('session_id=cs_cancel&canceled=1');
  answer({ settled: false, publicUrl: null });
  render(<InvoiceReturn />);
  expect(await screen.findByTestId('invoice-return-failed')).toHaveTextContent('Payment was not completed');
});

it('a return without a session id points back to the email link', async () => {
  at('');
  render(<InvoiceReturn />);
  expect(await screen.findByTestId('invoice-return-failed')).toBeInTheDocument();
  expect(portalApi.settlePublicReturn).not.toHaveBeenCalled();
});
