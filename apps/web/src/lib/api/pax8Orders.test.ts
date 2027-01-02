import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import {
  addPax8OrderLine,
  type AddPax8OrderLineRequest,
  listPax8Orders,
  listPax8Products,
  listPax8Subscriptions,
  readData,
  readListPage,
  updatePax8OrderLine,
  type UpdatePax8OrderLineRequest,
} from './pax8Orders';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

describe('Pax8 ordering API client', () => {
  it('does not expose tenant linkage as client-controlled add-line input', () => {
    expectTypeOf<AddPax8OrderLineRequest>().not.toHaveProperty('contractLineId');
  });

  it('limits staged-line PATCH input to provisioning fields', () => {
    expectTypeOf<UpdatePax8OrderLineRequest>().not.toHaveProperty('contractLineId');
    expectTypeOf<UpdatePax8OrderLineRequest>().not.toHaveProperty('action');
    expectTypeOf<UpdatePax8OrderLineRequest>().not.toHaveProperty('quantity');
    expectTypeOf<UpdatePax8OrderLineRequest>().not.toHaveProperty('pax8ProductId');
  });
  it('scopes the order list to the selected organization', () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response());
    void listPax8Orders('org/one', 3);
    expect(fetchWithAuth).toHaveBeenCalledWith('/pax8/orders?orgId=org%2Fone&limit=50&page=3');
  });

  it('sends the product search as it is typed, and named products as one parameter', () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response());
    void listPax8Products({ search: '50% & more', page: 2, limit: 50 });
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/pax8/products?search=50%25+%26+more&page=2&limit=50');
    void listPax8Products({ productIds: ['a', 'b'], limit: 100 });
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/pax8/products?productIds=a%2Cb&limit=100');
  });

  it('asks for the subscriptions in the order that is named, and in none when none is', () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response());
    const { signal } = new AbortController();
    void listPax8Subscriptions('org-1', { page: 2, limit: 50, search: 'a&b', sort: 'product', order: 'desc' }, signal);
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/pax8/subscriptions?orgId=org-1&page=2&limit=50&search=a%26b&sort=product&order=desc', { signal });
    void listPax8Subscriptions('org-1', { page: 1, limit: 100 });
    expect(fetchWithAuth).toHaveBeenLastCalledWith('/pax8/subscriptions?orgId=org-1&page=1&limit=100', { signal: undefined });
  });

  it('does not take a page without its total for a whole list', async () => {
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    await expect(readListPage(answer({ data: [1], pagination: { total: 9 } }), 'x')).resolves.toEqual({ rows: [1], total: 9 });
    await expect(readListPage(answer({ data: [1] }), 'Malformed')).rejects.toThrow('Malformed');
    await expect(readListPage(answer({ error: 'boom' }, 500), 'x')).rejects.toThrow('boom');
  });

  it('sends only the staged-line editable fields through PATCH', () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response());
    void updatePax8OrderLine('order-1', 'line-1', {
      commitmentTermId: 'commit-1',
      provisioningDetails: [{ key: 'domain', values: ['acme.example'] }],
    });
    expect(fetchWithAuth).toHaveBeenCalledWith('/pax8/orders/order-1/lines/line-1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        commitmentTermId: 'commit-1',
        provisioningDetails: [{ key: 'domain', values: ['acme.example'] }],
      }),
    });
  });

  it('does not send a client-selected contract line when staging a subscription change', () => {
    vi.mocked(fetchWithAuth).mockResolvedValue(new Response());
    void addPax8OrderLine('order-1', {
      action: 'change_quantity',
      targetSubscriptionId: 'subscription-1',
      quantity: '12',
    });
    expect(fetchWithAuth).toHaveBeenCalledWith('/pax8/orders/order-1/lines', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'change_quantity',
        targetSubscriptionId: 'subscription-1',
        quantity: '12',
      }),
    });
  });

  it('fails closed on a successful response without the expected data envelope', async () => {
    const response = new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
    await expect(readData(response, 'Malformed Pax8 response')).rejects.toThrow('Malformed Pax8 response');
  });
});
