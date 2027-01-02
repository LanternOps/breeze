import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const fetchWithAuth = vi.fn();
vi.mock('../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a), registerOrgIdProvider: vi.fn() }));
const opens = vi.hoisted(() => ({ org: true, site: true }));
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => opens }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...a: unknown[]) => navigateTo(...a) }));

import { CustomerDomainsCard } from './CustomerDomainsCard';
import { WHOLE_ENTITY_NAME } from '../shared/EntityLink';

function jsonRes(body: unknown, ok = true, status = 200) {
  return { ok, status, json: async () => body } as unknown as Response;
}

const ROWS = [
  {
    id: '1', domain: 'acme.com', orgId: 'o-1', orgName: 'ACME', autoCreateContact: true, isActive: true,
    state: 'verified', method: 'dns_txt',
  },
  {
    id: '2', domain: 'acme.co.uk', orgId: 'o-1', orgName: 'ACME', autoCreateContact: false, isActive: true,
    state: 'declared', method: null,
  },
  // An API build before W05a sends no verification fields: the row reads as declared.
  { id: '3', domain: 'globex.com', orgId: 'o-2', orgName: 'Globex', autoCreateContact: true, isActive: false },
];

beforeEach(() => {
  fetchWithAuth.mockReset();
  navigateTo.mockReset();
});

describe('CustomerDomainsCard (read-only summary)', () => {
  it('lists every mapping with its organization and state', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    const row1 = await screen.findByTestId('customer-domain-row-1');
    expect(within(row1).getByText('acme.com')).toBeInTheDocument();
    expect(within(row1).getByText('ACME')).toBeInTheDocument();
    expect(within(row1).getByTestId('customer-domain-state-1')).toHaveTextContent(/verified · DNS/i);
    expect(screen.getByTestId('customer-domain-state-2')).toHaveTextContent(/declared — mail routing only/i);
    expect(screen.getByTestId('customer-domain-state-3')).toHaveTextContent(/declared — mail routing only/i);
    expect(screen.getByTestId('customer-domains-managed-per-org')).toHaveTextContent(/managed per organization/i);
  });

  it('wraps a long name of an organization, so that it does not push the status under the fixed column', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    const link = within(await screen.findByTestId('customer-domain-row-1')).getByRole('link', { name: /ACME/ });
    expect(link.className).toContain(WHOLE_ENTITY_NAME);
  });

  it('CustomerDomainsCard renders no add, edit or delete controls', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    await screen.findByTestId('customer-domain-row-1');
    const card = screen.getByTestId('customer-domains-card');
    expect(within(card).queryByRole('textbox')).toBeNull();
    expect(within(card).queryByRole('checkbox')).toBeNull();
    // The one choice is the order of the cards on a phone; the headers sort the table.
    expect(within(card).getAllByRole('combobox')).toEqual([screen.getByTestId('customer-domains-sort')]);
    expect(within(card).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? ''))
      .toEqual(['Sort by Domain', 'Sort by Organization', 'Sort by Status']);
    // Only the list read; never the org picker or a write.
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
    expect(fetchWithAuth).toHaveBeenCalledWith('/ticket-config/inbound-domains');
  });

  it("each summary row links to the org's #domains tab", async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    const row = await screen.findByTestId('customer-domain-row-3');
    expect(within(row).getByTestId('customer-domain-manage-3').getAttribute('href')).toBe('/settings/organizations/o-2#domains');
  });

  it('a load failure offers a retry', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'boom' }, false, 500));
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    fireEvent.click(await screen.findByTestId('customer-domains-error-retry'));
    await waitFor(() => expect(screen.getByTestId('customer-domain-row-1')).toBeInTheDocument());
  });

  it('a person who is no administrator gets no card, and no Retry that cannot help', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'admin' }, false, 403));
    render(<CustomerDomainsCard />);
    await waitFor(() => expect(screen.queryByTestId('customer-domains-card')).toBeNull());
  });

  it('a malformed body lands in the error state, not an empty list', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: { not: 'an array' } }));
    render(<CustomerDomainsCard />);
    expect(await screen.findByTestId('customer-domains-error')).toBeInTheDocument();
  });

  const many = (count: number) => Array.from({ length: count }, (_, i) => ({
    id: `m${i}`, domain: `d${String(count - i).padStart(2, '0')}.example`, orgId: 'o-1', orgName: 'ACME', autoCreateContact: true, isActive: true,
  }));
  const domains = () => screen.getAllByTestId(/^customer-domain-row-/).map((row) => row.querySelector('td')?.textContent);

  it('sorts by domain, organization and status from the headers', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    await screen.findByTestId('customer-domain-row-1');
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Domain' }));
    expect(domains()).toEqual(['acme.co.uk', 'acme.com', 'globex.com']);
    fireEvent.click(screen.getByTestId('customer-domains-sort-org'));
    fireEvent.click(screen.getByTestId('customer-domains-sort-org'));
    expect(domains()[0]).toBe('globex.com');
    fireEvent.click(screen.getByTestId('customer-domains-sort-status'));
    expect(domains().at(-1)).toBe('acme.com');
  });

  it('a long list has pages, and a sort orders all of it', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: many(60) }));
    render(<CustomerDomainsCard />);
    await screen.findByTestId('customer-domain-row-m0');
    expect(domains()).toHaveLength(50);
    fireEvent.click(screen.getByTestId('customer-domains-sort-domain'));
    expect(domains()[0]).toBe('d01.example');
    fireEvent.click(screen.getByTestId('customer-domains-pager-next'));
    expect(domains()).toHaveLength(10);
    expect(window.location.hash).toBe('');
  });

  it('the organization opens its record, and is text for a reader who may not open it', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS.slice(2) }));
    const { unmount } = render(<CustomerDomainsCard />);
    const links = await screen.findAllByRole('link', { name: 'Globex' });
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/organizations/o-2', '/organizations/o-2']);
    unmount();
    opens.org = false;
    render(<CustomerDomainsCard />);
    expect(within(await screen.findByTestId('customer-domain-row-3')).getByText('Globex')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Globex' })).toBeNull();
    opens.org = true;
  });

  it('on a phone each domain is a card with its organization, its state and the way to manage it', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    const card = within(await screen.findByTestId('customer-domain-card-1'));
    expect(card.getByText('acme.com')).toBeInTheDocument();
    expect(card.getByRole('link', { name: 'ACME' })).toHaveAttribute('href', '/organizations/o-1');
    expect(card.getByText(/verified · DNS/i)).toBeInTheDocument();
    expect(card.getByRole('link', { name: 'Manage' })).toHaveAttribute('href', '/settings/organizations/o-1#domains');
  });

  it('the choice above the cards orders them as a header orders the table', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: ROWS }));
    render(<CustomerDomainsCard />);
    fireEvent.change(await screen.findByTestId('customer-domains-sort'), { target: { value: 'domain:desc' } });
    expect(screen.getAllByTestId(/^customer-domain-card-\d/).map((card) => card.querySelector('p')?.textContent))
      .toEqual(['globex.com', 'acme.com', 'acme.co.uk']);
    expect(domains()[0]).toBe('globex.com');
  });

  it('says so when no domain is mapped', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ data: [] }));
    render(<CustomerDomainsCard />);
    expect(await screen.findByTestId('customer-domains-empty')).toBeInTheDocument();
  });
});
