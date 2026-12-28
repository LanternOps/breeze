import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
  AuthSessionExpiredError: class AuthSessionExpiredError extends Error {},
}));
vi.mock('../integrations/LinkSubscriptionPicker', () => ({
  default: () => <div data-testid="mock-picker" />,
}));

import ContractPax8Drawer from './ContractPax8Drawer';

const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });

const baseSub = {
  id: 'sub-1',
  orgId: 'org-1',
  productName: 'Microsoft 365 E3',
  vendorName: 'Microsoft',
  quantity: 5,
  unitPrice: '42.5',
  currencyCode: 'USD',
  contractLineId: null,
};

function renderOpen() {
  return render(
    <ContractPax8Drawer open orgId="org-1" integrationId="int-1" onClose={vi.fn()} onLinked={vi.fn()} />,
  );
}

beforeEach(() => {
  fetchWithAuth.mockReset();
});

describe('ContractPax8Drawer pick list', () => {
  it('shows the Pax8 sell price alongside vendor and quantity', async () => {
    fetchWithAuth.mockResolvedValue(ok([baseSub]));
    renderOpen();
    const meta = await screen.findByTestId('contract-pax8-meta-sub-1');
    expect(meta.textContent).toBe('Microsoft · qty 5 · USD 42.50/ea');
  });

  it('omits the price segment when the subscription has no sell price', async () => {
    fetchWithAuth.mockResolvedValue(ok([{ ...baseSub, unitPrice: null }]));
    renderOpen();
    const meta = await screen.findByTestId('contract-pax8-meta-sub-1');
    expect(meta.textContent).toBe('Microsoft · qty 5');
  });

  it('omits a zero price and marks an already-linked subscription', async () => {
    fetchWithAuth.mockResolvedValue(ok([{ ...baseSub, unitPrice: '0', contractLineId: 'line-9' }]));
    renderOpen();
    const meta = await screen.findByTestId('contract-pax8-meta-sub-1');
    expect(meta.textContent).toBe('Microsoft · qty 5 · already linked');
  });

  it('defaults to USD when the subscription has no currency code', async () => {
    fetchWithAuth.mockResolvedValue(ok([{ ...baseSub, currencyCode: null }]));
    renderOpen();
    const meta = await screen.findByTestId('contract-pax8-meta-sub-1');
    expect(meta.textContent).toBe('Microsoft · qty 5 · USD 42.50/ea');
  });
});

describe('ContractPax8Drawer dialog semantics', () => {
  it('renders a modal dialog and moves focus inside on open', async () => {
    fetchWithAuth.mockResolvedValue(ok([baseSub]));
    renderOpen();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // Focus lands on the first focusable control inside the dialog (the close button).
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });
});

describe('ContractPax8Drawer load failures', () => {
  it('surfaces an error when the subscriptions request is not ok', async () => {
    fetchWithAuth.mockResolvedValue(new Response('{"error":"nope"}', { status: 500 }));
    renderOpen();
    expect(await screen.findByTestId('contract-pax8-error')).toBeTruthy();
  });

  it('surfaces an error instead of hanging when the request throws', async () => {
    // A network failure rejects the fetch; the drawer must not sit on "Loading…".
    fetchWithAuth.mockRejectedValue(new TypeError('network down'));
    renderOpen();
    expect(await screen.findByTestId('contract-pax8-error')).toBeTruthy();
  });
});

describe('ContractPax8Drawer beyond the first page', () => {
  const page = (from: number, count: number, total: number, n: number) => new Response(JSON.stringify({
    data: Array.from({ length: count }, (_, i) => ({ ...baseSub, id: `sub-${from + i}` })),
    pagination: { page: n, limit: 100, total },
  }), { status: 200 });

  it('says how many are shown and reaches the rest', async () => {
    fetchWithAuth.mockResolvedValueOnce(page(1, 100, 130, 1)).mockResolvedValueOnce(page(101, 30, 130, 2));
    renderOpen();
    expect(await screen.findByTestId('contract-pax8-shown')).toHaveTextContent('Showing 100 of 130');
    fireEvent.click(screen.getByTestId('contract-pax8-more'));
    expect(await screen.findByTestId('contract-pax8-meta-sub-130')).toBeInTheDocument();
    expect(String(fetchWithAuth.mock.calls[1]![0])).toContain('page=2');
    expect(screen.getByTestId('contract-pax8-meta-sub-1')).toBeInTheDocument();
    expect(screen.queryByTestId('contract-pax8-more')).toBeNull();
  });

  it('keeps the rows when a later page cannot be read, and offers it again', async () => {
    fetchWithAuth.mockResolvedValueOnce(page(1, 100, 101, 1)).mockResolvedValueOnce(new Response('{}', { status: 500 }))
      .mockResolvedValueOnce(page(101, 1, 101, 2));
    renderOpen();
    fireEvent.click(await screen.findByTestId('contract-pax8-more'));
    const failed = await screen.findByTestId('contract-pax8-more-error');
    expect(screen.getByTestId('contract-pax8-meta-sub-1')).toBeInTheDocument();
    fireEvent.click(within(failed).getByRole('button'));
    expect(await screen.findByTestId('contract-pax8-meta-sub-101')).toBeInTheDocument();
  });

  it('drops a late answer for the organization before', async () => {
    let late: (r: Response) => void = () => {};
    fetchWithAuth.mockImplementation((url: string) => (url.includes('orgId=org-1')
      ? new Promise<Response>((r) => { late = r; })
      : Promise.resolve(ok([{ ...baseSub, id: 'sub-2', orgId: 'org-2', productName: 'Of Globex' }]))));
    const props = { open: true, integrationId: 'int-1', onClose: vi.fn(), onLinked: vi.fn() };
    const { rerender } = render(<ContractPax8Drawer {...props} orgId="org-1" />);
    rerender(<ContractPax8Drawer {...props} orgId="org-2" />);
    await screen.findByText('Of Globex');
    await act(async () => { late(ok([baseSub])); });
    expect(screen.getByText('Of Globex')).toBeInTheDocument();
    expect(screen.queryByText('Microsoft 365 E3')).toBeNull();
  });

  it('shows no count when everything fits', async () => {
    fetchWithAuth.mockResolvedValue(page(1, 1, 1, 1));
    renderOpen();
    await screen.findByTestId('contract-pax8-meta-sub-1');
    expect(screen.queryByTestId('contract-pax8-shown')).toBeNull();
  });

  it('says that the list could not be read when the answer has no list', async () => {
    fetchWithAuth.mockResolvedValue(new Response('{}', { status: 200 }));
    renderOpen();
    expect(await screen.findByTestId('contract-pax8-error')).toBeInTheDocument();
    expect(screen.queryByTestId('contract-pax8-empty')).toBeNull();
  });
});
