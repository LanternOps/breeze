import { i18n, loadLocale } from '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ApiKeyList, { ApiKeyOrganization, type ApiKey } from './ApiKeyList';
import { useAuthStore } from '../../stores/auth';

const phone = vi.hoisted(() => ({ on: false }));
const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<typeof import('../../stores/auth')>()), fetchWithAuth: fetchMock }));
vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table, cards }: { table: ReactNode; cards: ReactNode }) => (phone.on ? cards : table) }));

/** The list with what `GET /api-keys` answers. */
async function renderKeys(rows: ApiKey[]) {
  fetchMock.mockImplementation(async () => new Response(JSON.stringify({ data: rows, pagination: { page: 1, limit: 50, total: rows.length } }), { status: 200 }));
  render(<ApiKeyList onView={vi.fn()} />);
  await screen.findByTestId(`api-keys-${phone.on ? 'cards-card' : 'table-row'}-${rows[0]!.id}`);
}
beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/settings/api-keys');
  useAuthStore.setState({ user: null });
});


const opens = vi.hoisted(() => ({ org: true, site: true }));
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => opens }));

describe('ApiKeyOrganization', () => {
  const apiKey = { orgId: 'org-1', orgName: 'Acme' } as Parameters<typeof ApiKeyOrganization>[0]['apiKey'];

  it('opens the record, and is text for a viewer who may not open it', () => {
    const { rerender } = render(<ApiKeyOrganization apiKey={apiKey} />);
    expect(screen.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-1');
    opens.org = false;
    rerender(<ApiKeyOrganization apiKey={{ ...apiKey }} />);
    expect(screen.getByText('Acme')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    opens.org = true;
  });
});

// #9950: expiry used to show only in the View modal.
describe('ApiKeyList expiry column', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  const base = {
    keyPrefix: 'brz_abc',
    scopes: ['devices:read'],
    createdAt: '2026-09-01T00:00:00.000Z',
    lastUsedAt: null,
    status: 'active' as const,
    rateLimit: null,
  };

  it('shows the expiry date in the language of the person, or Never for a key without one', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    const expiresAt = '2027-01-15T12:00:00.000Z';
    await renderKeys([
          { ...base, id: 'k-dated', name: 'Dated', expiresAt },
          { ...base, id: 'k-open', name: 'Open', expiresAt: null },
        ]);
    expect(screen.getByRole('columnheader', { name: /Läuft ab/ })).toBeInTheDocument();
    expect(screen.getByTestId('api-key-expires-k-dated').textContent).toBe('15.1.2027');
    expect(screen.getByTestId('api-key-expires-k-open').textContent).toBe('Niemals');
  });
});

describe('ApiKeyList with long names', () => {
  // One long name made its column 421 px wide, and every column from Scopes on lay under the fixed actions.
  it('caps the width of the name, which wraps, and of the organization, which wraps too', async () => {
    const name = 'Supercalifragilisticexpialidociousantidisestablish';
    await renderKeys([{ id: 'k-long', name, orgId: 'org-1', orgName: 'Harbour office with a long name', keyPrefix: 'brz_abc', scopes: ['devices:read'],
      createdAt: '2026-09-01T00:00:00.000Z', lastUsedAt: null, status: 'active', rateLimit: null, expiresAt: null }]);
    expect(screen.getByText(name)).toHaveClass('block', 'break-words', 'sm:max-w-24', '2xl:max-w-48');
    expect(screen.getByTestId('api-key-org-k-long')).toHaveClass('block', 'wrap-break-word', 'sm:max-w-20', '2xl:max-w-48');
    expect(screen.getByTestId('api-key-org-k-long').textContent).toBe('Harbour office with a long name');
  });
});

describe('ApiKeyList column order', () => {
  const key: ApiKey = { id: 'k-1', name: 'Key', orgId: 'org-1', orgName: 'Acme', keyPrefix: 'brz_abc', scopes: ['devices:read'],
    createdAt: '2026-09-01T00:00:00.000Z', lastUsedAt: null, status: 'active', rateLimit: null, expiresAt: null };
  const heads = () => screen.getAllByRole('columnheader').map((head) => head.textContent?.trim()).slice(0, 4);

  it('has the status third, before the columns that can lie under the fixed actions', async () => {
    await renderKeys([key]);
    expect(heads()).toEqual(['Name', 'Organization', 'Status', 'Key Prefix']);
  });

  it('keeps the order that a person chose', async () => {
    useAuthStore.setState({ user: { id: 'u-1' } as never, preferencesUnread: false });
    const chosen = ['name', 'keyPrefix', 'organization', 'scopes', 'createdAt', 'lastUsedAt', 'expiresAt', 'status'];
    window.localStorage.setItem('breeze.list.u-1.settings.api-keys',
      JSON.stringify({ v: 1, columns: chosen.map((id) => ({ id, visible: true })), pageSize: 50 }));
    await renderKeys([key]);
    expect(heads()).toEqual(['Name', 'Key Prefix', 'Organization', 'Scopes']);
  });
});

describe('ApiKeyList MCP domains badge (#6156)', () => {
  const base = {
    keyPrefix: 'brz_abc',
    createdAt: '2026-09-01T00:00:00.000Z',
    lastUsedAt: null,
    status: 'active' as const,
    expiresAt: null,
    rateLimit: null,
  };

  it('list badge renders All tools / N areas', async () => {
    await renderKeys([
          { ...base, id: 'k-all', name: 'All', scopes: ['ai:read'], mcpDomains: null },
          { ...base, id: 'k-two', name: 'Two', scopes: ['ai:read'], mcpDomains: ['tickets', 'devices'] },
          { ...base, id: 'k-one', name: 'One', scopes: ['ai:write'], mcpDomains: ['billing'] },
          { ...base, id: 'k-none', name: 'None', scopes: ['devices:read'], mcpDomains: null },
          { ...base, id: 'k-legacy', name: 'Legacy', scopes: ['ai:read'] },
        ]);
    expect(screen.getByTestId('api-key-mcp-domains-k-all').textContent).toBe('All tools');
    expect(screen.getByTestId('api-key-mcp-domains-k-two').textContent).toBe('2 areas');
    expect(screen.getByTestId('api-key-mcp-domains-k-one').textContent).toBe('1 area');
    expect(screen.queryByTestId('api-key-mcp-domains-k-none')).toBeNull();
    // A row without the field (older API) is unrestricted.
    expect(screen.getByTestId('api-key-mcp-domains-k-legacy').textContent).toBe('All tools');
  });
});

describe('ApiKeyList in another language', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('translates "Never" for an unused key and "None" for one without scopes', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    await renderKeys([{
          id: 'k-1', name: 'CI', keyPrefix: 'brz_abc', scopes: [], createdAt: '2026-09-01T00:00:00.000Z',
          lastUsedAt: null, status: 'active', expiresAt: '2027-01-15T12:00:00.000Z', rateLimit: null,
        }]);
    expect(screen.getByText('Niemals')).toBeInTheDocument();
    expect(screen.getByText('Keine')).toBeInTheDocument();
    expect(screen.queryByText('Never')).toBeNull();
    expect(screen.queryByText('None')).toBeNull();
  });
});

describe('ApiKeyList on a phone', () => {
  afterEach(() => { phone.on = false; });

  it('keeps the state, the last use and the expiry of a key in view', async () => {
    phone.on = true;
    const [used, ends] = ['2026-11-03T12:00:00Z', '2027-01-15T12:00:00Z'];
    await renderKeys([{
      id: 'k-1', name: 'CI', keyPrefix: 'brz_abc', scopes: [], createdAt: '2026-09-01T12:00:00Z', lastUsedAt: used, status: 'active', expiresAt: ends, rateLimit: null,
    }]);
    const card = screen.getByTestId('api-keys-cards-card-k-1');
    for (const text of ['CI', 'Active', new Date(used).toLocaleDateString(), new Date(ends).toLocaleDateString()]) expect(card).toHaveTextContent(text);
  });
});
