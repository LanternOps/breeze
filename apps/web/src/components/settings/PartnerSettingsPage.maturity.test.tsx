import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

import PartnerSettingsPage from './PartnerSettingsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // The header Save gates on partner-wide access (W2).
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../../stores/orgStore', () => ({ useOrgStore: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/authScope', () => ({
  getJwtClaims: vi.fn(() => ({ scope: 'partner', orgId: null, partnerId: 'partner-1' })),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
  loginPathWithNext: () => '/login',
}));
vi.mock('../auth/MfaPolicyOffBanner', () => ({ PARTNER_SETTINGS_SAVED_EVENT: 'breeze:partner-settings-saved', default: () => null }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('./KnownGuestsSettings', () => ({ default: () => <div data-testid="stub-known-guests" /> }));
vi.mock('../callerVerification/CallerVerificationPolicyForm', () => ({
  PartnerCallerVerificationPolicy: () => <div data-testid="stub-caller-verification-policy" />,
}));

// Flag state is mutable so a test can model "unresolved" (loaded=false) and then "settled".
const flag = vi.hoisted(() => ({ enabled: false, loaded: false }));
vi.mock('../../lib/useCallerVerificationEnabled', () => ({
  useCallerVerificationEnabled: () => flag.loaded && flag.enabled,
}));
const preview = vi.hoisted(() => ({ features: [] as string[] }));
vi.mock('../../stores/featuresStore', () => ({
  useFeaturesStore: Object.assign(
    (sel: (s: { loaded: boolean; previewFeatures: string[] }) => unknown) =>
      sel({ loaded: flag.loaded, previewFeatures: preview.features }),
    // The partners/me unit reads the sending-domains flag imperatively (#9949).
    { getState: () => ({ load: async () => {}, configOk: true, features: { sendingDomains: false } }) },
  ),
}));

// Fixture: no real Partner Settings tab belongs to a hidden feature yet, so the
// Known guests tab stands in for one.
vi.mock('./partnerSettings/tabRegistry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./partnerSettings/tabRegistry')>();
  return {
    ...actual,
    TAB_BY_KEY: { ...actual.TAB_BY_KEY, knownGuests: { ...actual.TAB_BY_KEY.knownGuests, feature: 'asset_circuits' } },
  };
});

const PARTNER = {
  id: 'partner-1', name: 'Acme MSP', slug: 'acme', type: 'partner', plan: 'pro',
  createdAt: '2026-02-09T00:00:00.000Z',
  settings: { timezone: 'UTC', dateFormat: 'MM/DD/YYYY', timeFormat: '12h', language: 'en', contact: {}, address: {} },
};
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: 'OK', json: async () => body }) as unknown as Response;

beforeEach(() => {
  flag.enabled = false;
  flag.loaded = false;
  preview.features = [];
  window.location.hash = '';
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (url: string) => {
    if (url === '/orgs/partners/me') return json(PARTNER);
    return json({ data: [] });
  });
  vi.mocked(useOrgStore).mockReturnValue({ currentPartnerId: 'partner-1', isLoading: false, adoptPartnerId: vi.fn() } as never);
});

describe('PartnerSettingsPage — a hidden feature\'s tab (feature maturity registry)', () => {
  it('a deep link to a hidden tab never mounts its panel and shows the default tab', async () => {
    window.location.hash = '#known-guests';
    render(<PartnerSettingsPage />);
    await screen.findByTestId('partner-settings-panel-heading');
    expect(screen.queryByTestId('stub-known-guests')).toBeNull();
    expect(screen.getByTestId('partner-settings-tab-company')).toHaveAttribute('aria-current', 'page');
  });

  it('the same deep link opens the panel once the server previews the feature', async () => {
    preview.features = ['asset_circuits'];
    window.location.hash = '#known-guests';
    render(<PartnerSettingsPage />);
    expect(await screen.findByTestId('stub-known-guests')).toBeInTheDocument();
  });

  it('a hashchange to a hidden tab after mount keeps the panel unmounted', async () => {
    render(<PartnerSettingsPage />);
    await screen.findByTestId('partner-settings-panel-heading');
    window.location.hash = '#known-guests';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId('stub-known-guests')).toBeNull();
    expect(screen.getByTestId('partner-settings-tab-company')).toHaveAttribute('aria-current', 'page');
  });
});
