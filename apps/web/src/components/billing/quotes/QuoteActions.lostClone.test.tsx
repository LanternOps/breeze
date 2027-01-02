/** "Clone" inside a quote, without an answer: the copy is looked for before the same button may be pressed again. */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import QuoteActions from './QuoteActions';
import type { QuoteDetail } from './quoteTypes';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../../shared/Toast';

vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('../../../stores/orgStore', () => ({ useOrgStore: (sel: (s: { organizations: unknown[] }) => unknown) => sel({ organizations: [{ id: 'org-1', name: 'Acme' }, { id: 'org-2', name: 'Globex' }] }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: Object.assign(() => null, { getState: () => ({ tokens: null, user: { id: 'user-1' } }) }),
}));
vi.mock('../../shared/Toast', () => ({ showToast: vi.fn() }));
// A short wait, so that the tests need not sit through the real one.
vi.mock('../shared/secondLook', () => ({ SECOND_LOOK_MS: 60 }));

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;
const lost = () => { throw new TypeError('Failed to fetch'); };
const quote = { id: 'q-1', quoteNumber: 'Q-1', title: 'Firewall', orgId: 'org-1', siteId: null, status: 'sent', currencyCode: 'USD', subtotal: '100.00', total: '100.00', createdBy: 'user-1' };
const detail = {
  quote,
  blocks: [],
  lines: [{ id: 'l-1', quoteId: 'q-1', name: 'Servers', description: null, quantity: '12.00', unitPrice: '1.00', lineTotal: '12.00', contractLineType: 'per_device_group', deviceGroupId: 'g-1', siteId: null, customerVisible: true }],
} as unknown as QuoteDetail;

let rows: Record<string, unknown>[];
let posts: number;
let answer: (make: () => Response) => Promise<Response> | Response;
let listWorks: boolean;
let over: Record<string, unknown>;
beforeEach(() => {
  vi.clearAllMocks();
  rows = []; posts = 0; listWorks = true; over = {}; answer = (make) => make();
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts += 1;
      const asked = JSON.parse(String(init.body)) as { orgId: string; title: string };
      return answer(() => {
        const id = `new-${rows.length + 1}`;
        rows = [{ ...quote, id, status: 'draft', orgId: asked.orgId, title: asked.title, createdAt: new Date().toISOString(), ...over }, ...rows];
        return json({ data: { id, deviceSetDrift: [] } });
      });
    }
    return listWorks ? json({ data: rows }) : lost();
  });
  render(<QuoteActions detail={detail} variant="header" />);
});

const openClone = () => { fireEvent.click(screen.getByTestId('quote-actions-menu')); fireEvent.click(screen.getByTestId('quote-clone')); };
const button = () => screen.getByTestId('quote-clone-confirm');
const press = async () => { fireEvent.click(button()); await act(async () => {}); };
const messages = () => vi.mocked(showToast).mock.calls.map(([x]) => x);
const toOrg2 = async () => { fireEvent.click(screen.getByTestId('quote-clone-org-trigger')); fireEvent.click(await screen.findByText('Globex')); };
const unread = () => waitFor(() => expect(within(screen.getByTestId('quote-clone-lost')).getByRole('button', { name: 'Retry' })).not.toHaveAttribute('aria-disabled'));

describe('"Clone" inside a quote without an answer', () => {
  it.each([['no answer', lost], ['a gateway answer', () => json(null, 504)], ['a page of a gateway', () => json('<html>')]])('%s, and the copy was made: opens it, once', async (_n, fail) => {
    answer = (make) => { make(); return fail(); };
    openClone();
    fireEvent.click(button());
    await press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/new-1'));
    expect(posts).toBe(1);
    expect(messages()).toEqual([{ type: 'success', message: 'Quote cloned.' }]);
    expect(screen.queryByTestId('quote-clone-confirm')).toBeNull();
  });

  it('lost before the server: says that no copy is there, keeps the title, and a second press makes the one', async () => {
    answer = lost;
    openClone();
    fireEvent.change(screen.getByTestId('quote-clone-title'), { target: { value: 'Second site' } });
    await press();
    await waitFor(() => expect(screen.getByTestId('quote-clone-lost')).toHaveTextContent('there is no new draft in it'));
    expect(messages()).toEqual([]);
    expect(screen.getByTestId('quote-clone-title')).toHaveValue('Second site');
    answer = (make) => make();
    await press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/new-1'));
    expect(rows).toHaveLength(1);
  });

  it('the list cannot be read: the button is held with the reason, and the copy is found when the browser is online', async () => {
    answer = (make) => { make(); return lost(); };
    listWorks = false;
    openClone();
    await press();
    await unread();
    expect(button()).toBeEnabled();
    expect(button()).toHaveAttribute('aria-disabled', 'true');
    expect(button()).toHaveAccessibleDescription(/not known whether the draft was created/);
    await press();
    expect(posts).toBe(1);
    listWorks = true;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/new-1'));
  });

  it('another title was typed meanwhile: a message with a link, and the window stays', async () => {
    answer = (make) => { make(); return lost(); };
    listWorks = false;
    openClone();
    await press();
    await unread();
    fireEvent.change(screen.getByTestId('quote-clone-title'), { target: { value: 'Another' } });
    listWorks = true;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(messages()).toEqual([expect.objectContaining({ message: 'Quote cloned.', action: expect.objectContaining({ label: 'Open the draft' }) })]));
    expect(navigateTo).not.toHaveBeenCalled();
    expect(screen.getByTestId('quote-clone-title')).toHaveValue('Another');
  });

  it('a copy for another customer that was found: the warning about its devices is there too', async () => {
    // Lines that count devices are counted anew for that customer.
    over = { subtotal: '0.00' };
    answer = (make) => { make(); return lost(); };
    openClone();
    await toOrg2();
    await press();
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/new-1'));
    expect(messages()).toEqual([
      { type: 'success', message: 'Quote cloned.' },
      { type: 'warning', message: expect.stringMatching(/device/i) },
    ]);
  });

  it('refused: the reason, the window stays, and a second press asks again', async () => {
    answer = () => json({ error: 'Not for this customer' }, 409);
    openClone();
    await press();
    expect(messages()).toEqual([expect.objectContaining({ type: 'error', message: 'Not for this customer' })]);
    expect(screen.queryByTestId('quote-clone-lost')).toBeNull();
    await press();
    expect(posts).toBe(2);
    expect(rows).toHaveLength(0);
  });

  it('a slow answer: a second press is no second request', async () => {
    let finish!: () => void;
    answer = (make) => new Promise((resolve) => { finish = () => resolve(make()); });
    openClone();
    await press();
    await press();
    await act(async () => finish());
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/new-1'));
    expect(posts).toBe(1);
  });
});
