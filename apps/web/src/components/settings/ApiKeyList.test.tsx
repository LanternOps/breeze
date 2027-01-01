import { i18n, loadLocale } from '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ApiKeyList, { ApiKeyOrganization } from './ApiKeyList';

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

describe('ApiKeyList status filter select accessible name (#7156)', () => {
  it('gives the status filter select a real accessible name', () => {
    render(<ApiKeyList apiKeys={[]} />);
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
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
    render(
      <ApiKeyList
        apiKeys={[
          { ...base, id: 'k-dated', name: 'Dated', expiresAt },
          { ...base, id: 'k-open', name: 'Open', expiresAt: null },
        ]}
      />,
    );
    expect(screen.getByRole('columnheader', { name: 'Läuft ab' })).toBeInTheDocument();
    expect(screen.getByTestId('api-key-expires-k-dated').textContent).toBe('15.1.2027');
    expect(screen.getByTestId('api-key-expires-k-open').textContent).toBe('Niemals');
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

  it('list badge renders All tools / N areas', () => {
    render(
      <ApiKeyList
        apiKeys={[
          { ...base, id: 'k-all', name: 'All', scopes: ['ai:read'], mcpDomains: null },
          { ...base, id: 'k-two', name: 'Two', scopes: ['ai:read'], mcpDomains: ['tickets', 'devices'] },
          { ...base, id: 'k-one', name: 'One', scopes: ['ai:write'], mcpDomains: ['billing'] },
          { ...base, id: 'k-none', name: 'None', scopes: ['devices:read'], mcpDomains: null },
          { ...base, id: 'k-legacy', name: 'Legacy', scopes: ['ai:read'] },
        ]}
      />,
    );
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
    render(
      <ApiKeyList
        apiKeys={[{
          id: 'k-1', name: 'CI', keyPrefix: 'brz_abc', scopes: [], createdAt: '2026-09-01T00:00:00.000Z',
          lastUsedAt: null, status: 'active', expiresAt: '2027-01-15T12:00:00.000Z', rateLimit: null,
        }]}
      />,
    );
    expect(screen.getByText('Niemals')).toBeInTheDocument();
    expect(screen.getByText('Keine')).toBeInTheDocument();
    expect(screen.queryByText('Never')).toBeNull();
    expect(screen.queryByText('None')).toBeNull();
  });
});
