import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { expectAsks, expectClosesFreely, expectStays, pageAsks } from '@/lib/__tests__/windowAsks';
import InvoiceSendComposer from './InvoiceSendComposer';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'org' }) }));

const onClose = vi.fn();
const show = (over: { open?: boolean; sending?: boolean } = {}) => (
  <InvoiceSendComposer open sending={false} onClose={onClose} onSend={() => {}} orgId="o1" invoiceNumber={null}
    title="Send invoice" intro="Review" confirmLabel="Send" sendingLabel="Sending" defaultDeviceAppendix {...over} />
);
const win = { named: 'Send invoice', onClose, cancel: () => screen.getByRole('button', { name: 'Cancel' }) };
const to = () => screen.getByTestId('invoice-send-to');
beforeEach(() => {
  onClose.mockClear();
  vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, json: async () => ({ billingContact: { email: 'billing@example.com' } }) } as Response);
});

it('asks before a typed message is lost, not for the address it filled in itself', async () => {
  const view = render(show());
  await waitFor(() => expect(to()).toHaveValue('billing@example.com'));
  expectClosesFreely(win);
  fireEvent.change(screen.getByTestId('invoice-send-message'), { target: { value: 'As discussed on the phone.' } });
  view.rerender(show({ sending: true }));
  expectStays(win);
  view.rerender(show());
  await expectAsks(win);
  // Sent, or discarded: the closed window holds nothing.
  view.rerender(show({ open: false }));
  expect(pageAsks()).toBe(false);
});

it('asks for an address that was typed before the one on file arrived', async () => {
  let arrive!: (r: Response) => void;
  vi.mocked(fetchWithAuth).mockReturnValue(new Promise((r) => { arrive = r; }));
  render(show());
  fireEvent.change(to(), { target: { value: 'owner@example.com' } });
  arrive({ ok: true, json: async () => ({ billingContact: { email: 'billing@example.com' } }) } as Response);
  await waitFor(() => expect(pageAsks()).toBe(true));
  expect(to()).toHaveValue('owner@example.com');
  await expectAsks(win);
});
