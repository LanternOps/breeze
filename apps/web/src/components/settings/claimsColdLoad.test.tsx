import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

// The auth store and authScope are real: a directly opened page has no token at
// first paint. No read answers, so nothing but the token redraws the components.
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(() => new Promise(() => {})),
}));
vi.mock('../../stores/featuresStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/featuresStore')>()),
  useToolSourcesGate: () => ({ enabled: false, loaded: true }),
  useFlowsGate: () => ({ enabled: false, loaded: true }),
}));
vi.mock('../../lib/wispVisibility', () => ({ useWispEnabled: () => false }));
vi.mock('../../lib/autopayVisibility', () => ({ useAutopayEnabled: () => false }));
vi.mock('../extensions/useExtensionNavigation', () => {
  const links: never[] = [];
  return { useExtensionNavigation: () => links };
});
vi.mock('./CatalogItemsTab', () => ({ default: () => <div data-testid="stub-items" /> }));
vi.mock('./CatalogDefaultsCard', () => ({ default: () => null }));

import { useAuthStore } from '../../stores/auth';
import BusinessHoursCard from './BusinessHoursCard';
import CatalogSettingsPage from './CatalogSettingsPage';
import SettingsCatalog from './SettingsCatalog';

function tokenArrives(claims: Record<string, unknown>) {
  act(() => useAuthStore.setState({
    tokens: { accessToken: `h.${btoa(JSON.stringify(claims))}.s`, expiresInSeconds: 900 },
  }));
}
const ORG = { scope: 'organization', orgId: 'org-1' };

describe('settings pages opened before the access token is there', () => {
  beforeEach(() => {
    useAuthStore.setState({
      tokens: null,
      user: { id: 'u1', email: 'a@example.test', name: 'A', permissions: [{ resource: '*', action: '*' }] },
    } as never);
  });
  afterEach(() => useAuthStore.setState({ tokens: null, user: null }));

  it('drops the partner-only cards from the settings home for an organization user', () => {
    render(<SettingsCatalog />);
    expect(screen.getByTestId('settings-card-billing')).toBeInTheDocument();
    tokenArrives(ORG);
    expect(screen.queryByTestId('settings-card-billing')).toBeNull();
    expect(screen.getByTestId('settings-card-roles')).toBeInTheDocument();
  });

  it('says that the product catalog is for partner accounts to an organization user', () => {
    render(<CatalogSettingsPage />);
    expect(screen.queryByTestId('catalog-settings-org-scope')).toBeNull();
    tokenArrives(ORG);
    expect(screen.getByTestId('catalog-settings-org-scope')).toBeInTheDocument();
    expect(screen.queryByTestId('stub-items')).toBeNull();
  });

  it('takes the business hours card away from an organization user', () => {
    const { container } = render(<BusinessHoursCard />);
    expect(container).not.toBeEmptyDOMElement();
    tokenArrives(ORG);
    expect(container).toBeEmptyDOMElement();
  });
});
