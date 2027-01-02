import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Pax8OrgTab from './Pax8OrgTab';
import { Pax8OrgSubscriptionList } from './Pax8OrgSubscriptionList';
import {
  listPax8Companies,
  listPax8Orders,
  listPax8Products,
  getProductDependencies,
  addPax8OrderLine,
  getPax8Order,
  preflightPax8Order,
  submitPax8Order,
} from '../../lib/api/pax8Orders';
import { i18n, loadLocale } from '../../lib/i18n';

/** What the server answers for a page of subscriptions, by the question that was sent. */
const readSubscriptions = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: async (address: string) => {
    const url = new URL(address, 'http://api.example.com');
    if (url.pathname !== '/pax8/subscriptions') return new Response('{}', { status: 404 });
    const { orgId, page, limit, ...more } = Object.fromEntries(url.searchParams);
    return readSubscriptions(orgId, { page: Number(page), limit: Number(limit), ...more });
  },
}));
vi.mock('../../lib/api/pax8Orders', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api/pax8Orders')>();
  return {
    ...actual,
    listPax8Companies: vi.fn(),
    listPax8Orders: vi.fn(),
    listPax8Products: vi.fn(),
    getProductDependencies: vi.fn(),
    addPax8OrderLine: vi.fn(),
    getPax8Order: vi.fn(),
    preflightPax8Order: vi.fn(),
    submitPax8Order: vi.fn(),
  };
});

// Each row is drawn twice, as a table row and as a card for a phone; these tests are about the row.
vi.mock('../shared/ResponsiveTable', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: React.ReactNode }) => <div>{table}</div>,
}));

const response = (payload: unknown) => Promise.resolve(new Response(JSON.stringify(payload), {
  status: 200, headers: { 'content-type': 'application/json' },
}));

const paged = (data: unknown[], total = data.length) => response({ data, pagination: { total } });
const failed = () => Promise.resolve(new Response('{}', { status: 500 }));

const order = (id: string, orgId = 'org-1') => ({
  id,
  integrationId: 'integration-1',
  partnerId: 'partner-1',
  orgId,
  pax8CompanyId: 'company-1',
  status: 'draft',
  source: 'direct',
  sourceQuoteId: null,
  pax8OrderId: null,
  error: null,
  submittedAt: null,
  createdAt: '2026-07-14T00:00:00Z',
  updatedAt: '2026-07-14T00:00:00Z',
} as const);

beforeEach(async () => {
  vi.clearAllMocks();
  window.location.hash = '#pax8';
  await i18n.changeLanguage('en');
});

afterEach(async () => {
  await act(() => i18n.changeLanguage('en'));
});

describe('Pax8 subscription ledger display', () => {
  const show = (row: Record<string, unknown>) => {
    readSubscriptions.mockImplementation(() => paged([row]));
    render(<Pax8OrgSubscriptionList orgId="org-1" drafts={{}} onDraft={vi.fn()} onChangeQuantity={vi.fn()} onCancel={vi.fn()} busyId={null} />);
  };

  it('uses Breeze quantity as primary and never invents Pax8 zero', async () => {
    show({
      id: 'snapshot-1', pax8SubscriptionId: 'sub-1', productId: 'product-1',
      productName: 'Microsoft 365', status: 'Active', breezeQuantity: '12.00',
      quantity: '0.00', quantityKnown: false, lastSeenAt: '2026-07-14T12:00:00Z',
    });
    expect(await screen.findByTestId('pax8-breeze-quantity-snapshot-1')).toHaveTextContent('12');
    expect(screen.getByTestId('pax8-reported-quantity-snapshot-1')).toHaveTextContent('Not reported');
    expect(screen.queryByTestId('pax8-drift-snapshot-1')).not.toBeInTheDocument();
  });

  it('shows drift only when Pax8 reported a known disagreement', async () => {
    show({
      id: 'snapshot-2', pax8SubscriptionId: 'sub-2', productId: 'product-2',
      productName: 'SentinelOne', status: 'Active', breezeQuantity: '9.00',
      quantity: '8.00', quantityKnown: true, lastSeenAt: '2026-07-14T12:00:00Z',
    });
    expect(await screen.findByTestId('pax8-drift-snapshot-2')).toBeInTheDocument();
  });
});

describe('Pax8 organization mapping state', () => {
  it('teaches the next mapping action when the org is unmapped', async () => {
    vi.mocked(listPax8Companies).mockImplementation(() => response({
      data: [{
        pax8CompanyId: 'company-1', pax8CompanyName: 'Acme', status: 'Active',
        mappedOrgId: null, mappedOrgName: null, ignored: false, lastSeenAt: null,
      }],
      integrationId: 'integration-1',
    }));
    readSubscriptions.mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([]));

    render(<Pax8OrgTab orgId="org-1" />);

    expect(await screen.findByTestId('pax8-mapping-empty')).toHaveTextContent(/map this organization/i);
    expect(screen.getByRole('combobox', { name: /pax8 company/i })).toBeInTheDocument();
    expect(screen.getByTestId('pax8-new-order')).toBeDisabled();
  });

  describe('the subscriptions by page', () => {
    const row = (id: string, over: Record<string, unknown> = {}) => ({ id, pax8SubscriptionId: `pax8-${id}`, productId: 'prod-1', productName: `Product ${id}`, status: 'Active',
      breezeQuantity: '1.00', quantity: '1.00', quantityKnown: true, lastSeenAt: null, contractLineId: `line-${id}`, ...over });
    const pageOf = (org: string, { page, limit, search }: { page: number; limit: number; search?: string }) => (search
      ? paged(search === 'nothing' ? [] : [row('found')])
      : paged(Array.from({ length: Math.min(limit, 120 - (page - 1) * limit) }, (_, n) => row(`${org}-${(page - 1) * limit + n}`)), 120));

    beforeEach(() => {
      vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
      vi.mocked(listPax8Orders).mockImplementation((org) => paged([order('44444444-4444-4444-8444-444444444444', org)]));
      vi.mocked(listPax8Products).mockImplementation(() => paged([]));
      readSubscriptions.mockImplementation(pageOf);
      vi.mocked(getPax8Order).mockImplementation((id) => response({ data: { order: order(id), lines: [] } }));
    });

    it('says how many there are, and opens the later ones', async () => {
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      expect(await screen.findByTestId('pax8-subscriptions-pager-range')).toHaveTextContent('1–50 of 120');
      await user.click(screen.getByTestId('pax8-subscriptions-pager-last'));
      expect(await screen.findByTestId('pax8-breeze-quantity-org-1-119')).toBeInTheDocument();
      expect(screen.queryByTestId('pax8-breeze-quantity-org-1-0')).not.toBeInTheDocument();
    });

    it('asks for the order by product, and its head says so and offers no other', async () => {
      render(<Pax8OrgTab orgId="org-1" />);
      const list = await screen.findByTestId('pax8-subscriptions-table');
      expect(readSubscriptions).toHaveBeenCalledWith('org-1', { page: 1, limit: 50, sort: 'product', order: 'asc' });
      expect(within(list).getByRole('columnheader', { name: 'Product' })).toHaveAttribute('aria-sort', 'ascending');
      expect(screen.queryAllByTestId(/^pax8-subscriptions-table-sort-/)).toEqual([]);
    });

    // One long name took the room of the column where the new quantity is typed.
    it('caps the width of the product, which wraps', async () => {
      readSubscriptions.mockImplementation(() => paged([row('long', { productName: 'Supercalifragilisticexpialidociousantidisestablish' })]));
      render(<Pax8OrgTab orgId="org-1" />);
      await screen.findByTestId('pax8-breeze-quantity-long');
      const name = screen.getByText('Supercalifragilisticexpialidociousantidisestablish');
      expect(name).toHaveClass('break-words');
      expect(name.parentElement).toHaveClass('sm:max-w-24', '2xl:max-w-48');
    });

    it('searches on the server, and a search without a match is not an empty ledger', async () => {
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      await user.click(await screen.findByTestId('pax8-subscriptions-pager-last'));
      await user.type(screen.getByTestId('pax8-subscriptions-search'), 'found');
      expect(await screen.findByTestId('pax8-breeze-quantity-found')).toBeInTheDocument();
      expect(readSubscriptions).toHaveBeenLastCalledWith('org-1', { page: 1, limit: 50, search: 'found', sort: 'product', order: 'asc' });
      await user.clear(screen.getByTestId('pax8-subscriptions-search'));
      await user.type(screen.getByTestId('pax8-subscriptions-search'), 'nothing');
      expect(await screen.findByTestId('pax8-subscriptions-state-no-match')).toBeInTheDocument();
      expect(screen.queryByTestId('pax8-subscriptions-empty')).not.toBeInTheDocument();
    });

    it('says that the subscriptions could not be read, beside the rest of the tab, and reads them again', async () => {
      let fail = true;
      readSubscriptions.mockImplementation((org, query) => (fail ? failed() : pageOf(org, query)));
      render(<Pax8OrgTab orgId="org-1" />);
      const retry = await screen.findByTestId('pax8-subscriptions-state-retry');
      expect(screen.getByTestId('pax8-company-mapping')).toBeInTheDocument();
      expect(screen.queryByTestId('pax8-subscriptions-empty')).not.toBeInTheDocument();
      fail = false;
      await userEvent.click(retry);
      expect(await screen.findByTestId('pax8-breeze-quantity-org-1-0')).toBeInTheDocument();
    });

    it('does not show a late page of the organization before, nor what was typed for it', async () => {
      const user = userEvent.setup();
      let late: (value: Response) => void = () => {};
      // The same subscription on both, so that what was typed would show.
      readSubscriptions.mockImplementation((org, query) => (query.page === 2
        ? new Promise<Response>((resolve) => { late = resolve; }) : paged([row('shared'), row(`${org}-0`)], 120)));
      const { rerender } = render(<Pax8OrgTab orgId="org-1" />);
      await screen.findByTestId('pax8-breeze-quantity-org-1-0');
      const typed = () => screen.getByRole('spinbutton', { name: 'Target quantity for Product shared' });
      await user.clear(typed());
      await user.type(typed(), '9');
      await user.click(screen.getByTestId('pax8-subscriptions-pager-next'));
      rerender(<Pax8OrgTab orgId="org-2" />);
      await screen.findByTestId('pax8-breeze-quantity-org-2-0');
      expect(typed()).toHaveValue(1);
      await act(async () => { late(await paged([row('late')], 120)); });
      expect(screen.queryByTestId('pax8-breeze-quantity-late')).not.toBeInTheDocument();
      expect(screen.getByTestId('pax8-breeze-quantity-org-2-0')).toBeInTheDocument();
    });

    it('keeps a typed quantity over another page, and sends nothing for it', async () => {
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      const field = () => screen.getByRole('spinbutton', { name: 'Target quantity for Product org-1-3' });
      await screen.findByTestId('pax8-breeze-quantity-org-1-3');
      await user.clear(field());
      await user.type(field(), '9');
      await user.click(screen.getByTestId('pax8-subscriptions-pager-next'));
      await screen.findByTestId('pax8-breeze-quantity-org-1-60');
      await user.click(screen.getByTestId('pax8-subscriptions-pager-first'));
      await screen.findByTestId('pax8-breeze-quantity-org-1-3');
      expect(field()).toHaveValue(9);
      expect(addPax8OrderLine).not.toHaveBeenCalled();
    });

    it('asks no question of the organization before', async () => {
      const user = userEvent.setup();
      let late: (value: Response) => void = () => {};
      vi.mocked(getProductDependencies).mockImplementation(() => new Promise<Response>((resolve) => { late = resolve; }));
      const { rerender } = render(<Pax8OrgTab orgId="org-1" />);
      await user.click(await screen.findByTestId('pax8-subscriptions-menu-org-1-0'));
      await user.click(screen.getByTestId('pax8-subscriptions-action-cancel-org-1-0'));
      rerender(<Pax8OrgTab orgId="org-2" />);
      await screen.findByTestId('pax8-breeze-quantity-org-2-0');
      await act(async () => { late(await response({ data: { commitments: [{ id: 'c', term: 'Monthly', allowForQuantityIncrease: true, allowForQuantityDecrease: true, allowForEarlyCancellation: true, cancellationFeeApplied: false }] } })); });
      expect(screen.queryByText(/Stage cancellation for/)).not.toBeInTheDocument();
    });

    it('comes back from an order on the page it was opened from', async () => {
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      await user.click(await screen.findByTestId('pax8-subscriptions-pager-last'));
      await screen.findByTestId('pax8-breeze-quantity-org-1-119');
      await user.click(screen.getByTestId('pax8-order-44444444-4444-4444-8444-444444444444'));
      expect(await screen.findByTestId('pax8-order-builder')).toBeInTheDocument();
      expect(window.location.hash).toMatch(/^#pax8\/44444444-4444-4444-8444-444444444444&/);
      await user.click(screen.getByRole('button', { name: /back to pax8/i }));
      expect(await screen.findByTestId('pax8-breeze-quantity-org-1-119')).toBeInTheDocument();
    });
  });

  it('blocks a quantity increase when the active commitment forbids it', async () => {
    vi.mocked(listPax8Companies).mockImplementation(() => response({
      data: [{
        pax8CompanyId: 'company-1', pax8CompanyName: 'Acme', status: 'Active',
        mappedOrgId: 'org-1', mappedOrgName: 'Acme', ignored: false, lastSeenAt: null,
      }], integrationId: 'integration-1',
    }));
    readSubscriptions.mockImplementation(() => response({
      data: [{
        id: 'snapshot-1', pax8SubscriptionId: 'sub-1', productId: 'prod-1', productName: 'Microsoft 365',
        status: 'Active', breezeQuantity: '5.00', quantity: '5.00', quantityKnown: true,
        lastSeenAt: '2026-07-14T00:00:00Z', contractLineId: 'contract-line-1',
      }], integrationId: 'integration-1',
    }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([{
      pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'Microsoft 365',
    }]));
    vi.mocked(getProductDependencies).mockImplementation(() => response({ data: { commitments: [{
      id: 'commit-1', term: 'Annual', allowForQuantityIncrease: false,
      allowForQuantityDecrease: true, allowForEarlyCancellation: true, cancellationFeeApplied: false,
    }] } }));

    render(<Pax8OrgTab orgId="org-1" />);
    const quantity = await screen.findByRole('spinbutton', { name: /target quantity/i });
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '6');
    await userEvent.click(screen.getByRole('button', { name: /stage change/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/does not allow quantity increases/i);
    expect(addPax8OrderLine).not.toHaveBeenCalled();
  });

  it('uses the snapshot active commitment when multiple dependency commitments exist', async () => {
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [{
      pax8CompanyId: 'company-1', pax8CompanyName: 'Acme', status: 'Active', mappedOrgId: 'org-1',
      mappedOrgName: 'Acme', ignored: false, lastSeenAt: null, orderReady: true,
      primaryAdminReady: true, primaryBillingReady: true, primaryTechnicalReady: true,
    }], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [{
      id: 'snapshot-1', pax8SubscriptionId: 'sub-1', productId: 'prod-1', productName: 'Microsoft 365',
      status: 'Active', breezeQuantity: '5.00', quantity: '5.00', quantityKnown: true,
      activeCommitmentId: 'active', activeCommitmentAmbiguous: false,
      lastSeenAt: '2026-07-14T00:00:00Z', contractLineId: 'contract-line-1',
    }], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([{
      id: '44444444-4444-4444-8444-444444444444', integrationId: 'integration-1', partnerId: 'partner-1',
      orgId: 'org-1', pax8CompanyId: 'company-1', status: 'draft', source: 'direct', sourceQuoteId: null,
      pax8OrderId: null, error: null, submittedAt: null, createdAt: '2026-07-14T00:00:00Z', updatedAt: '2026-07-14T00:00:00Z',
    }]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([{
      pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'Microsoft 365',
    }]));
    vi.mocked(getProductDependencies).mockImplementation(() => response({ data: { commitments: [
      { id: 'other', term: 'Annual', allowForQuantityIncrease: false, allowForQuantityDecrease: false, allowForEarlyCancellation: false, cancellationFeeApplied: false },
      { id: 'active', term: 'Monthly', allowForQuantityIncrease: true, allowForQuantityDecrease: true, allowForEarlyCancellation: true, cancellationFeeApplied: false },
    ] } }));
    vi.mocked(addPax8OrderLine).mockImplementation(() => response({ data: { id: 'line-1' } }));

    render(<Pax8OrgTab orgId="org-1" />);
    const quantity = await screen.findByRole('spinbutton', { name: /target quantity/i });
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '6');
    await userEvent.click(screen.getByRole('button', { name: /stage change/i }));

    await vi.waitFor(() => expect(addPax8OrderLine).toHaveBeenCalledWith(
      '44444444-4444-4444-8444-444444444444',
      { action: 'change_quantity', targetSubscriptionId: 'sub-1', quantity: '6' },
    ));
  });

  it('fails closed when the snapshot active commitment forbids the requested action', async () => {
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [{
      pax8CompanyId: 'company-1', pax8CompanyName: 'Acme', status: 'Active', mappedOrgId: 'org-1',
      mappedOrgName: 'Acme', ignored: false, lastSeenAt: null, orderReady: true,
      primaryAdminReady: true, primaryBillingReady: true, primaryTechnicalReady: true,
    }], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [{
      id: 'snapshot-1', pax8SubscriptionId: 'sub-1', productId: 'prod-1', productName: 'Microsoft 365',
      status: 'Active', breezeQuantity: '5.00', quantity: '5.00', quantityKnown: true,
      activeCommitmentId: 'blocked', activeCommitmentAmbiguous: false,
      lastSeenAt: '2026-07-14T00:00:00Z', contractLineId: 'contract-line-1',
    }], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([]));
    vi.mocked(getProductDependencies).mockImplementation(() => response({ data: { commitments: [
      { id: 'allowed', term: 'Annual', allowForQuantityIncrease: true, allowForQuantityDecrease: true, allowForEarlyCancellation: true, cancellationFeeApplied: false },
      { id: 'blocked', term: 'Monthly', allowForQuantityIncrease: false, allowForQuantityDecrease: true, allowForEarlyCancellation: true, cancellationFeeApplied: false },
    ] } }));

    render(<Pax8OrgTab orgId="org-1" />);
    const quantity = await screen.findByRole('spinbutton', { name: /target quantity/i });
    await userEvent.clear(quantity);
    await userEvent.type(quantity, '6');
    await userEvent.click(screen.getByRole('button', { name: /stage change/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/does not allow quantity increases/i);
    expect(addPax8OrderLine).not.toHaveBeenCalled();
  });

  it('stages cancellation by subscription identity without sending tenant linkage', async () => {
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [{
      pax8CompanyId: 'company-1', pax8CompanyName: 'Acme', status: 'Active', mappedOrgId: 'org-1',
      mappedOrgName: 'Acme', ignored: false, lastSeenAt: null, orderReady: true,
      primaryAdminReady: true, primaryBillingReady: true, primaryTechnicalReady: true,
    }], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [{
      id: 'snapshot-1', pax8SubscriptionId: 'sub-1', productId: 'prod-1', productName: 'Microsoft 365',
      status: 'Active', breezeQuantity: '5.00', quantity: '5.00', quantityKnown: true,
      activeCommitmentId: 'active', activeCommitmentAmbiguous: false,
      lastSeenAt: '2026-07-14T00:00:00Z', contractLineId: 'contract-line-1',
    }], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([order('44444444-4444-4444-8444-444444444444')]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([{
      pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'Microsoft 365',
    }]));
    vi.mocked(getProductDependencies).mockImplementation(() => response({ data: { commitments: [{
      id: 'active', term: 'Monthly', allowForQuantityIncrease: true, allowForQuantityDecrease: true,
      allowForEarlyCancellation: true, cancellationFeeApplied: false,
    }] } }));
    vi.mocked(addPax8OrderLine).mockImplementation(() => response({ data: { id: 'line-1' } }));

    render(<Pax8OrgTab orgId="org-1" />);
    await userEvent.click(await screen.findByTestId('pax8-subscriptions-menu-snapshot-1'));
    await userEvent.click(screen.getByTestId('pax8-subscriptions-action-cancel-snapshot-1'));
    await userEvent.click(screen.getByRole('button', { name: 'Stage cancellation' }));

    await vi.waitFor(() => expect(addPax8OrderLine).toHaveBeenCalledWith(
      '44444444-4444-4444-8444-444444444444',
      { action: 'cancel', targetSubscriptionId: 'sub-1' },
    ));
  });

  describe('the question before a cancellation', () => {
    const seed = (fee: boolean, over: Record<string, unknown> = {}) => {
      vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
      readSubscriptions.mockImplementation(() => response({ data: [{
        id: 'snapshot-1', pax8SubscriptionId: 'sub-1', productId: 'prod-1', productName: 'Mail security',
        status: 'Active', breezeQuantity: '5.00', quantity: '4.00', quantityKnown: true,
        lastSeenAt: '2026-07-14T00:00:00Z', contractLineId: 'contract-line-1', ...over,
      }] }));
      vi.mocked(listPax8Orders).mockImplementation(() => paged([order('44444444-4444-4444-8444-444444444444')]));
      vi.mocked(listPax8Products).mockImplementation(() => paged([]));
      vi.mocked(getProductDependencies).mockImplementation(() => response({ data: { commitments: [{
        id: 'c', term: 'Annual', allowForQuantityIncrease: true, allowForQuantityDecrease: true,
        allowForEarlyCancellation: true, cancellationFeeApplied: fee,
      }] } }));
    };
    const ask = async (user: ReturnType<typeof userEvent.setup>) => {
      const menu = await screen.findByTestId('pax8-subscriptions-menu-snapshot-1');
      act(() => menu.focus());
      await user.keyboard('{Enter}');
      const item = await screen.findByTestId('pax8-subscriptions-action-cancel-snapshot-1');
      act(() => item.focus());
      await user.keyboard('{Enter}');
      return screen.findByRole('dialog', { name: 'Stage cancellation for Mail security?' });
    };

    it('is a dialog with the focus in it, naming the subscription, the quantity and the fee', async () => {
      seed(true);
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      const dialog = await ask(user);
      await waitFor(() => expect(dialog).toContainElement(document.activeElement as HTMLElement));
      expect(dialog).toHaveTextContent('sub-1');
      expect(dialog).toHaveTextContent(/quantity: 5(?!\.)/i);
      expect(dialog).toHaveTextContent('early-cancellation fee applies');
      expect(addPax8OrderLine).not.toHaveBeenCalled();
    });

    it('says nothing of a fee when there is none, and keeping it leads back to the row', async () => {
      seed(false);
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      const dialog = await ask(user);
      expect(dialog).not.toHaveTextContent(/fee/i);
      act(() => within(dialog).getByRole('button', { name: 'Keep subscription' }).focus());
      await user.keyboard('{Enter}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('pax8-subscriptions-menu-snapshot-1')));
      expect(addPax8OrderLine).not.toHaveBeenCalled();
    });

    it('is not asked over an order that was opened meanwhile, nor after it', async () => {
      seed(true);
      vi.mocked(getPax8Order).mockImplementation((id) => response({ data: { order: order(id), lines: [] } }));
      let late: (value: Response) => void = () => {};
      vi.mocked(getProductDependencies).mockImplementation(() => new Promise<Response>((resolve) => { late = resolve; }));
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      await user.click(await screen.findByTestId('pax8-subscriptions-menu-snapshot-1'));
      await user.click(screen.getByTestId('pax8-subscriptions-action-cancel-snapshot-1'));
      await user.click(screen.getByTestId('pax8-order-44444444-4444-4444-8444-444444444444'));
      await screen.findByTestId('pax8-order-builder');
      await act(async () => late(await response({ data: { commitments: [{ id: 'c', term: 'Annual', allowForQuantityIncrease: true,
        allowForQuantityDecrease: true, allowForEarlyCancellation: true, cancellationFeeApplied: true }] } })));
      await user.click(screen.getByRole('button', { name: /back to pax8/i }));
      await screen.findByTestId('pax8-subscriptions-menu-snapshot-1');
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('sends it once for two presses, and stays open when that is refused', async () => {
      seed(true);
      let answer: (value: Response) => void = () => {};
      vi.mocked(addPax8OrderLine).mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
      const user = userEvent.setup();
      render(<Pax8OrgTab orgId="org-1" />);
      const dialog = await ask(user);
      const yes = within(dialog).getByRole('button', { name: 'Stage cancellation' });
      act(() => yes.focus());
      await user.keyboard('{Enter}{Enter}');
      await waitFor(() => expect(addPax8OrderLine).toHaveBeenCalledTimes(1));
      expect(yes).toHaveAttribute('aria-disabled', 'true');
      await act(async () => answer(new Response('{"error":"no"}', { status: 500 })));
      await waitFor(() => expect(yes).toHaveAttribute('aria-disabled', 'false'));
      expect(screen.getByRole('dialog')).toBe(dialog);
      expect(document.activeElement).toBe(yes);
      await user.keyboard('{Enter}');
      await waitFor(() => expect(addPax8OrderLine).toHaveBeenCalledTimes(2));
    });
  });

  it('fails closed for a deep-linked order belonging to another organization', async () => {
    window.location.hash = '#pax8/44444444-4444-4444-8444-444444444444';
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([]));
    vi.mocked(getPax8Order).mockImplementation(() => response({ data: {
      order: {
        id: '44444444-4444-4444-8444-444444444444', integrationId: 'integration-1', partnerId: 'partner-1',
        orgId: 'org-2', pax8CompanyId: 'company-2', status: 'draft', source: 'direct', sourceQuoteId: null,
        pax8OrderId: null, error: null, submittedAt: null, createdAt: '2026-07-14T00:00:00Z', updatedAt: '2026-07-14T00:00:00Z',
      }, lines: [],
    } }));

    render(<Pax8OrgTab orgId="org-1" />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/organization/i);
    expect(screen.queryByTestId('pax8-submit')).not.toBeInTheDocument();
    expect(preflightPax8Order).not.toHaveBeenCalled();
    expect(submitPax8Order).not.toHaveBeenCalled();
  });

  it('writes exact order hashes and follows root/order hash navigation', async () => {
    const firstId = '44444444-4444-4444-8444-444444444444';
    const secondId = '55555555-5555-4555-8555-555555555555';
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([order(firstId)]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([]));
    vi.mocked(getPax8Order).mockImplementation((id) => response({
      data: { order: order(id), lines: [] },
    }));

    render(<Pax8OrgTab orgId="org-1" />);

    await userEvent.click(await screen.findByRole('button', { name: /direct order/i }));
    expect(window.location.hash).toBe(`#pax8/${firstId}`);
    expect(await screen.findByTestId('pax8-order-builder')).toBeInTheDocument();
    expect(getPax8Order).toHaveBeenLastCalledWith(firstId);

    await userEvent.click(screen.getByRole('button', { name: /back to pax8/i }));
    expect(window.location.hash).toBe('#pax8');
    expect(await screen.findByTestId('pax8-org-tab')).toBeInTheDocument();

    act(() => {
      window.location.hash = `#pax8/${secondId}`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByTestId('pax8-order-builder')).toBeInTheDocument();
    expect(getPax8Order).toHaveBeenLastCalledWith(secondId);
  });

  it('localizes order-history status instead of displaying the wire enum', async () => {
    await loadLocale('es-419');
    await act(() => i18n.changeLanguage('es-419'));
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([order('44444444-4444-4444-8444-444444444444')]));
    vi.mocked(listPax8Products).mockImplementation(() => paged([]));

    render(<Pax8OrgTab orgId="org-1" />);

    expect(await screen.findByText('Borrador')).toBeInTheDocument();
    expect(screen.queryByText('draft')).not.toBeInTheDocument();
  });
});

describe('Pax8 orders by page', () => {
  const id = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;
  const TOTAL = 120;
  const pageOf = (page: number, orgId = 'org-1') => paged(
    Array.from({ length: Math.min(50, TOTAL - (page - 1) * 50) }, (_, n) => order(id((page - 1) * 50 + n), orgId)), TOTAL);

  beforeEach(() => {
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    vi.mocked(listPax8Products).mockImplementation(() => paged([]));
    vi.mocked(listPax8Orders).mockImplementation((org, page) => pageOf(page, org));
    vi.mocked(getPax8Order).mockImplementation((orderId) => response({ data: { order: order(orderId), lines: [] } }));
  });

  it('counts all orders and opens the oldest one, and is on the same page afterwards', async () => {
    const user = userEvent.setup();
    render(<Pax8OrgTab orgId="org-1" />);
    expect(await screen.findByTestId('pax8-orders-pager-range')).toHaveTextContent('1–50 of 120');
    await user.click(screen.getByTestId('pax8-orders-pager-last'));
    await user.click(await screen.findByTestId(`pax8-order-${id(119)}`));
    expect(window.location.hash).toBe(`#pax8/${id(119)}`);
    await user.click(await screen.findByRole('button', { name: /back to pax8/i }));
    expect(await screen.findByTestId('pax8-orders-pager-range')).toHaveTextContent('101–120 of 120');
  });

  it('keeps the orders that are shown when another page cannot be read, and offers it again', async () => {
    const user = userEvent.setup();
    let fail = true;
    vi.mocked(listPax8Orders).mockImplementation((_org, page) => (page === 2 && fail ? failed() : pageOf(page)));
    render(<Pax8OrgTab orgId="org-1" />);
    await user.click(await screen.findByTestId('pax8-orders-pager-next'));
    const notice = await screen.findByTestId('pax8-orders-page-error');
    expect(screen.getByTestId(`pax8-order-${id(0)}`)).toBeInTheDocument();
    expect(screen.getByTestId('pax8-orders-pager-range')).toHaveTextContent('1–50 of 120');
    fail = false;
    await user.click(within(notice).getByRole('button'));
    expect(await screen.findByTestId(`pax8-order-${id(50)}`)).toBeInTheDocument();
    expect(screen.queryByTestId('pax8-orders-page-error')).not.toBeInTheDocument();
  });

  it('drops a late page of the organization before, and starts the next one at page one', async () => {
    const user = userEvent.setup();
    let late: (value: Response) => void = () => {};
    vi.mocked(listPax8Orders).mockImplementation((org, page) => (page === 2
      ? new Promise<Response>((resolve) => { late = resolve; }) : pageOf(page, org)));
    const { rerender } = render(<Pax8OrgTab orgId="org-1" />);
    await user.click(await screen.findByTestId('pax8-orders-pager-next'));
    rerender(<Pax8OrgTab orgId="org-2" />);
    await screen.findByTestId('pax8-orders-pager-range');
    expect(listPax8Orders).toHaveBeenLastCalledWith('org-2', 1);
    await act(async () => { late(await pageOf(2)); });
    expect(screen.getByTestId('pax8-orders-pager-range')).toHaveTextContent('1–50 of 120');
    expect(screen.queryByTestId(`pax8-order-${id(50)}`)).not.toBeInTheDocument();
  });

  it('moves the focus on when a retry brought the page', async () => {
    const user = userEvent.setup();
    let fail = true;
    vi.mocked(listPax8Orders).mockImplementation((_org, page) => (page === 2 && fail ? failed() : pageOf(page)));
    render(<Pax8OrgTab orgId="org-1" />);
    await user.click(await screen.findByTestId('pax8-orders-pager-next'));
    const notice = await screen.findByTestId('pax8-orders-page-error');
    fail = false;
    await user.click(within(notice).getByRole('button'));
    await screen.findByTestId(`pax8-order-${id(50)}`);
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Orders' })).toHaveFocus());
  });

  it('does not let a late order replace the one opened after it', async () => {
    let late: (value: Response) => void = () => {};
    const quote = { ...order(id(2)), source: 'quote' };
    vi.mocked(getPax8Order).mockImplementation((orderId) => (orderId === id(1)
      ? new Promise<Response>((resolve) => { late = resolve; }) : response({ data: { order: quote, lines: [] } })));
    window.location.hash = `#pax8/${id(1)}`;
    render(<Pax8OrgTab orgId="org-1" />);
    await waitFor(() => expect(getPax8Order).toHaveBeenCalledWith(id(1)));
    act(() => {
      window.location.hash = `#pax8/${id(2)}`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    const shown = (await screen.findByTestId('pax8-order-builder')).textContent;
    await act(async () => { late(await response({ data: { order: order(id(1)), lines: [] } })); });
    expect(screen.getByTestId('pax8-order-builder').textContent).toBe(shown);
  });

  it('draws no pager when all orders are on one page', async () => {
    vi.mocked(listPax8Orders).mockImplementation(() => paged([order(id(1))]));
    render(<Pax8OrgTab orgId="org-1" />);
    await screen.findByTestId(`pax8-order-${id(1)}`);
    expect(screen.queryByTestId('pax8-orders-pager-range')).not.toBeInTheDocument();
  });
});

describe('Pax8 product names on an order', () => {
  const orderId = '44444444-4444-4444-8444-444444444444';
  const line = (productId: string) => ({
    id: `line-${productId}`, orderId, action: 'new_subscription', submitState: 'pending', pax8ProductId: productId, catalogItemId: null,
    billingTerm: 'Monthly', commitmentTermId: null, quantity: '1.00', provisioningDetails: [], targetSubscriptionId: null,
    resultSubscriptionId: null, contractLineId: null, sourceQuoteLineId: null, error: null, sortOrder: 0,
  });

  beforeEach(() => {
    window.location.hash = `#pax8/${orderId}`;
    vi.mocked(listPax8Companies).mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    readSubscriptions.mockImplementation(() => response({ data: [], integrationId: 'integration-1' }));
    vi.mocked(listPax8Orders).mockImplementation(() => paged([]));
    vi.mocked(getPax8Order).mockImplementation(() => response({ data: { order: order(orderId), lines: [line('prod-far')] } }));
  });

  it('reads the names of the products an order holds, wherever they are in the list', async () => {
    vi.mocked(listPax8Products).mockImplementation((query) => (query?.productIds
      ? paged(query.productIds.map((pax8ProductId) => ({ pax8ProductId, catalogItemId: 'cat-far', catalogName: 'Zeta Backup' })))
      : paged([{ pax8ProductId: 'prod-1', catalogItemId: 'cat-1', catalogName: 'Alpha' }], 230)));
    render(<Pax8OrgTab orgId="org-1" />);
    expect(await screen.findByTestId('pax8-order-line-line-prod-far')).toHaveTextContent('Zeta Backup');
    expect(listPax8Products).toHaveBeenCalledWith({ productIds: ['prod-far'], limit: 100 });
  });

  it('shows the order and says so when the names cannot be read', async () => {
    let fail = true;
    vi.mocked(listPax8Products).mockImplementation((query) => (query?.productIds
      ? (fail ? failed() : paged([{ pax8ProductId: 'prod-far', catalogItemId: 'cat-far', catalogName: 'Zeta Backup' }]))
      : paged([])));
    render(<Pax8OrgTab orgId="org-1" />);
    const notice = await screen.findByTestId('pax8-product-names-error');
    expect(screen.getByTestId('pax8-order-line-line-prod-far')).toHaveTextContent('prod-far');
    fail = false;
    await userEvent.click(within(notice).getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('pax8-order-line-line-prod-far')).toHaveTextContent('Zeta Backup'));
    expect(screen.queryByTestId('pax8-product-names-error')).not.toBeInTheDocument();
  });
});
