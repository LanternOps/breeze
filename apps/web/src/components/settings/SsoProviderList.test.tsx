import { beforeEach, describe, it, expect } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import SsoProviderList, { type SsoProvider } from './SsoProviderList';

function provider(overrides: Partial<SsoProvider>): SsoProvider {
  return {
    id: 'p-1',
    name: 'Okta',
    type: 'oidc',
    status: 'active',
    autoProvision: true,
    enforceSSO: false,
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('SsoProviderList status filter select accessible name (#7156)', () => {
  it('gives the status filter select a real accessible name', () => {
    render(<SsoProviderList providers={[]} />);
    expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
  });
});

describe('SsoProviderList partner badge', () => {
  it('renders a Partner badge for partner-wide providers', () => {
    render(<SsoProviderList providers={[provider({ id: 'a', name: 'Team Login', partnerId: 'pt-1' })]} />);
    expect(screen.getByTestId('sso-provider-partner-badge')).toBeTruthy();
  });

  it('does not render the badge for org-scoped providers', () => {
    render(<SsoProviderList providers={[provider({ id: 'b', name: 'Org Login', partnerId: null })]} />);
    expect(screen.queryByTestId('sso-provider-partner-badge')).toBeNull();
  });
});

describe('SsoProviderList shared redirect URI badge', () => {
  it('flags a provider still on the shared redirect URI', () => {
    render(<SsoProviderList providers={[provider({ id: 'a', redirectUriMode: 'shared' })]} />);
    expect(screen.getByTestId('sso-provider-shared-callback-badge')).toBeTruthy();
  });

  it('shows no badge for a provider on its own redirect URI', () => {
    render(<SsoProviderList providers={[provider({ id: 'b', redirectUriMode: 'per_provider' })]} />);
    expect(screen.queryByTestId('sso-provider-shared-callback-badge')).toBeNull();
  });
});

describe('SsoProviderList sorting and pages', () => {
  const shown = () => screen.getAllByRole('row').slice(1).map((row) => row.querySelector('td')!.textContent);
  beforeEach(() => window.history.replaceState({}, '', '/settings/sso'));

  it('sorts by every column and keeps the order in the address', () => {
    render(<SsoProviderList providers={[
      provider({ id: 'b', name: 'Bravo', status: 'inactive', enforceSSO: true, createdAt: '2026-01-03T00:00:00Z' }),
      provider({ id: 'a', name: 'Alpha', status: 'testing', type: 'saml', createdAt: '2026-01-02T00:00:00Z' }),
      provider({ id: 'c', name: 'Charlie', createdAt: '2026-01-01T00:00:00Z' }),
    ]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Name' }));
    expect(shown()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(window.location.hash).toBe('#sort=name');
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Created' }));
    expect(shown()).toEqual(['Charlie', 'Alpha', 'Bravo']);
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Status' }));
    expect(shown()).toEqual(['Charlie', 'Bravo', 'Alpha']);
    fireEvent.click(screen.getByRole('button', { name: 'Sort by Type' }));
    expect(shown()).toEqual(['Bravo', 'Charlie', 'Alpha']);
    fireEvent.click(screen.getByTestId('sso-providers-sort-enforced'));
    expect(shown()).toEqual(['Bravo', 'Alpha', 'Charlie']);
  });

  it('has pages, and a search starts at the first one', () => {
    render(<SsoProviderList providers={Array.from({ length: 60 }, (_, i) => provider({ id: `p${i}`, name: `Provider ${i}` }))} />);
    expect(shown()).toHaveLength(50);
    fireEvent.click(screen.getByTestId('sso-providers-pager-next'));
    expect(shown()).toHaveLength(10);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'prov' } });
    expect(shown()[0]).toBe('Provider 0');
  });
});
