// What the subscriptions of one organization send, with which ids, and what is
// offered on each, whatever the list around them looks like.
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth';
import { isOff, psaRow as rowOf, psaRowAction as actionOf } from '../psa/psaListTestKit';
import Pax8OrgTab from './Pax8OrgTab';

const fetchWithAuthMock = vi.fn();
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: (...args: unknown[]) => fetchWithAuthMock(...args),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const ORDER = '44444444-4444-4444-8444-444444444444';
const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
const subscription = (id: string, over: Record<string, unknown> = {}) => ({
  id, pax8SubscriptionId: `pax8-${id}`, productId: `prod-${id}`, productName: `Product ${id}`, status: 'Active',
  breezeQuantity: '5.00', quantity: '5.00', quantityKnown: true, lastSeenAt: null, contractLineId: `line-${id}`,
  activeCommitmentId: 'commit-1', activeCommitmentAmbiguous: false, ...over,
});
const order = (status: string) => ({
  id: ORDER, integrationId: 'int-1', partnerId: 'p-1', orgId: 'org-1', pax8CompanyId: 'c1', status, source: 'direct',
  sourceQuoteId: null, pax8OrderId: null, error: null, submittedAt: null, createdAt: '2026-07-14T00:00:00Z', updatedAt: '2026-07-14T00:00:00Z',
});
let orders: unknown[] = [];

const sent = () => fetchWithAuthMock.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method)
  .map(([url, init]) => [(init as RequestInit).method, url, JSON.parse(String((init as RequestInit).body))]);

beforeEach(() => {
  orders = [order('draft')];
  window.localStorage.clear();
  window.location.hash = '#pax8';
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
  fetchWithAuthMock.mockReset();
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method) return json({ data: url === '/pax8/orders' ? order('draft') : { id: 'line' } });
    if (url.startsWith('/pax8/companies')) return json({ data: [{ pax8CompanyId: 'c1', pax8CompanyName: 'Acme', status: 'Active', mappedOrgId: 'org-1', mappedOrgName: 'Acme', ignored: false, lastSeenAt: null, orderReady: true }], integrationId: 'int-1' });
    if (url.startsWith('/pax8/subscriptions')) return json({ data: [subscription('a'), subscription('b'), subscription('free', { contractLineId: null, breezeQuantity: null })], pagination: { total: 3 } });
    if (url.startsWith(`/pax8/orders/${ORDER}`)) return json({ data: { order: order('draft'), lines: [] } });
    if (url.startsWith('/pax8/orders')) return json({ data: orders, pagination: { total: orders.length } });
    if (url.includes('/dependencies')) return json({ data: { commitments: [{ id: 'commit-1', term: 'Monthly', allowForQuantityIncrease: true, allowForQuantityDecrease: true, allowForEarlyCancellation: true, cancellationFeeApplied: false }] } });
    return json({ data: [], pagination: { total: 1 } });
  });
});

const typeQuantity = async (row: string, value: string) =>
  fireEvent.change(within(await rowOf(row)).getByRole('spinbutton'), { target: { value } });
const press = async (row: string, action: string) => fireEvent.click(actionOf(await rowOf(row), action)!);

describe('the requests of the Pax8 subscriptions of one organization', () => {
  it('reads the subscriptions of this organization, and sends nothing by itself', async () => {
    render(<Pax8OrgTab orgId="org-1" />);
    await rowOf('Product a');
    const reads = fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/pax8/subscriptions'));
    expect(reads.length).toBeGreaterThan(0);
    for (const url of reads) expect(Object.fromEntries(new URL(url, 'http://x').searchParams)).toMatchObject({ orgId: 'org-1', page: '1' });
    await typeQuantity('Product a', '7');
    expect(sent()).toEqual([]);
  });

  it('puts the typed quantity of the row on the open draft, and opens it', async () => {
    render(<Pax8OrgTab orgId="org-1" />);
    await typeQuantity('Product b', '7');
    await press('Product b', 'Stage change');
    await waitFor(() => expect(sent()).toEqual([
      ['POST', `/pax8/orders/${ORDER}/lines`, { action: 'change_quantity', targetSubscriptionId: 'pax8-b', quantity: '7' }],
    ]));
    expect(fetchWithAuthMock.mock.calls.map(([url]) => url)).toContain('/pax8/products/prod-b/dependencies');
    await waitFor(() => expect(window.location.hash.split('&')[0]).toBe(`#pax8/${ORDER}`));
  });

  it('makes a draft first when there is none', async () => {
    orders = [order('completed')];
    render(<Pax8OrgTab orgId="org-1" />);
    await typeQuantity('Product a', '3');
    await press('Product a', 'Stage change');
    await waitFor(() => expect(sent()).toEqual([
      ['POST', '/pax8/orders', { orgId: 'org-1' }],
      ['POST', `/pax8/orders/${ORDER}/lines`, { action: 'change_quantity', targetSubscriptionId: 'pax8-a', quantity: '3' }],
    ]));
  });

  it('asks before a cancellation, naming the product, and then sends the subscription of the row', async () => {
    render(<Pax8OrgTab orgId="org-1" />);
    await press('Product b', 'Cancel');
    expect(await screen.findByText('Stage cancellation for Product b?')).toBeInTheDocument();
    expect(sent()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Stage cancellation' }));
    await waitFor(() => expect(sent()).toEqual([
      ['POST', `/pax8/orders/${ORDER}/lines`, { action: 'cancel', targetSubscriptionId: 'pax8-b' }],
    ]));
  });

  it('offers a change only for another quantity, and nothing for a subscription without a contract line', async () => {
    render(<Pax8OrgTab orgId="org-1" />);
    const row = await rowOf('Product a');
    expect(isOff(actionOf(row, 'Stage change'))).toBe(true);
    await typeQuantity('Product a', '6');
    expect(isOff(actionOf(await rowOf('Product a'), 'Stage change'))).toBe(false);
    const free = await rowOf('Product free');
    expect(within(free).getByRole('spinbutton')).toBeDisabled();
    for (const action of ['Stage change', 'Cancel']) {
      const control = actionOf(free, action);
      expect(control === null || isOff(control)).toBe(true);
    }
  });
});

it('says that the Pax8 companies could not be read, not that the organization is not mapped', async () => {
  let broken = true;
  const answer = fetchWithAuthMock.getMockImplementation()!;
  fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) =>
    (broken && url.startsWith('/pax8/companies') ? Promise.resolve(new Response('<!doctype html>', { status: 200 })) : answer(url, init)));
  render(<Pax8OrgTab orgId="org-1" />);
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.getByRole('alert')).toHaveTextContent('invalid response');
  broken = false;
  fireEvent.click(retry);
  expect(await rowOf('Product a')).toBeInTheDocument();
});
