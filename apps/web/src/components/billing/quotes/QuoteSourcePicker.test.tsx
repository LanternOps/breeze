import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', async (original) => ({
  ...await original<object>(), fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));
vi.mock('../../../lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));

import { QuotesPage } from './QuotesPage';

const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const quote = (id: string, title: string) => ({
  id, quoteNumber: `Q-${id}`, title, orgId: 'org-1', status: 'accepted', currencyCode: 'USD', total: '1.00', createdAt: '2026-01-01T00:00:00Z',
});
const NEW = Array.from({ length: 50 }, (_, i) => quote(`n${i}`, 'Recent'));
const OLD = quote('old', 'Office network');

describe('Create quote, "Start from"', () => {
  let answer: (q: URLSearchParams) => Promise<Response> | Response;
  const byDefault = (q: URLSearchParams) => (q.get('search') === 'network'
    ? json({ data: [OLD], total: 1 })
    : q.get('search') ? json({ data: [], total: 0 }) : json({ data: NEW, total: 51 }));
  const searches = () => fetchWithAuth.mock.calls.map(([u]) => new URL(String(u), 'http://x'))
    .filter((u) => u.pathname === '/quotes' && u.searchParams.get('limit') === '50').map((u) => u.searchParams);
  const id = (s: string) => screen.queryByTestId(`quotes-create-source-${s}`);
  const type = (value: string) => fireEvent.change(id('search')!, { target: { value } });

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    answer = byDefault;
    fetchWithAuth.mockImplementation(async (input: string) => {
      const url = new URL(input, 'http://x');
      if (url.pathname === '/orgs/organizations') return json({ data: [{ id: 'org-1', name: 'Acme Corp' }] });
      if (url.pathname === '/quotes/old/clone') return json({ data: { id: 'copy' } });
      if (url.pathname === '/quotes') return url.searchParams.get('limit') ? answer(url.searchParams) : json({ data: NEW, total: 51 });
      return json({ data: [] });
    });
  });

  const open = async (props = {}) => {
    render(<QuotesPage {...props} />);
    await screen.findByTestId('quotes-table');
    fireEvent.click(screen.getByTestId('quotes-create-open'));
    fireEvent.change(await screen.findByTestId('quotes-create-org'), { target: { value: 'org-1' } });
    fireEvent.click(id('trigger')!);
    await waitFor(() => expect(id('option-n0')).toBeInTheDocument());
  };

  it('finds a quote the list has not loaded and starts from it', async () => {
    await open();
    expect(id('trigger')).toHaveTextContent('Blank quote');
    expect(id('option-old')).not.toBeInTheDocument();
    expect(id('note')).toHaveTextContent('first 50');
    for (const v of ['n', 'net', 'network']) type(v);
    await waitFor(() => expect(id('option-old')).toHaveTextContent('Q-old — Office network · Acme Corp'));
    expect(searches().map((q) => q.get('search')).filter(Boolean)).toEqual(['network']);
    // Every status can be a template.
    expect(searches().at(-1)!.has('status')).toBe(false);

    // Enter takes the match, not the blank entry.
    fireEvent.keyDown(id('search')!, { key: 'Enter' });
    expect(id('trigger')).toHaveTextContent('Q-old — Office network');
    // The choice stays visible although the next, unfiltered answer does not hold it.
    fireEvent.click(id('trigger')!);
    await waitFor(() => expect(id('option-n0')).toBeInTheDocument());
    expect(id('trigger')).toHaveTextContent('Q-old — Office network');
    expect(id('option-old')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('quotes-create-submit'));
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/billing/quotes/copy'));
  });

  it('can go back to a blank quote', async () => {
    await open();
    fireEvent.click(id('option-n0')!);
    expect(id('trigger')).toHaveTextContent('Q-n0');
    fireEvent.click(id('trigger')!);
    fireEvent.click(id('option-')!);
    expect(id('trigger')).toHaveTextContent('Blank quote');
  });

  it('says when nothing matches, and Enter then keeps the present choice', async () => {
    await open();
    fireEvent.click(id('option-n0')!);
    fireEvent.click(id('trigger')!);
    type('zzz');
    expect(id('note')).toHaveTextContent('Searching');
    await waitFor(() => expect(id('note')).toHaveTextContent('No matching quotes.'));
    fireEvent.keyDown(id('search')!, { key: 'Enter' });
    expect(id('trigger')).toHaveTextContent('Q-n0');
  });

  it('Escape closes the list and leaves the dialog open', async () => {
    await open();
    fireEvent.keyDown(id('search')!, { key: 'Escape' });
    expect(id('search')).not.toBeInTheDocument();
    expect(screen.getByTestId('quotes-create-dialog')).toBeInTheDocument();
  });

  it('says when the search failed and tries again', async () => {
    await open();
    answer = () => json({ error: 'x' }, 500);
    type('network');
    await waitFor(() => expect(id('retry')).toBeInTheDocument());
    expect(id('note')).toHaveTextContent("Couldn't search the quotes.");
    answer = byDefault;
    fireEvent.click(id('retry')!);
    expect(id('search')).toHaveFocus();
    await waitFor(() => expect(id('option-old')).toBeInTheDocument());
  });

  it('ignores the late answer to an older text', async () => {
    await open();
    let release!: (r: Response) => void;
    answer = (q) => (q.get('search') === 'slow' ? new Promise<Response>((r) => { release = r; }) : byDefault(q));
    type('slow');
    await waitFor(() => expect(searches().at(-1)!.get('search')).toBe('slow'));
    type('network');
    await waitFor(() => expect(id('option-old')).toBeInTheDocument());
    release(json({ data: [quote('late', 'Late')], total: 1 }));
    await new Promise((r) => { setTimeout(r, 20); });
    expect(id('option-late')).not.toBeInTheDocument();
    expect(id('option-old')).toBeInTheDocument();
  });

  it('stays inside the locked organization', async () => {
    await open({ lockedOrgId: 'org-1' });
    expect(searches().every((q) => q.get('orgId') === 'org-1')).toBe(true);
  });
});
