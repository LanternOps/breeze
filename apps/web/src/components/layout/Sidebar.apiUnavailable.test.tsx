import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async () => { throw new TypeError('Failed to fetch'); }),
  useAuthStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ user: { isPlatformAdmin: false, permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('../../stores/uiStore', () => ({ useUiStore: () => ({ isMobileMenuOpen: false, closeMobileMenu: vi.fn() }) }));
vi.mock('../extensions/useExtensionNavigation', () => ({ useExtensionNavigation: () => [] }));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner' }) }));
vi.mock('./BrandHeader', () => ({ default: () => null }));

import { i18n } from '@/lib/i18n';
import de from '@/locales/de-DE/common.json';
import Sidebar from './Sidebar';

afterEach(async () => { vi.unstubAllGlobals(); await act(async () => { await i18n.changeLanguage('en'); }); });

it('says in the language of the person that the API does not answer', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  render(<Sidebar currentPath="/" />);
  expect((await screen.findAllByText(/· API unavailable/)).length).toBeGreaterThan(0);
  i18n.addResourceBundle('de-DE', 'common', de);
  await act(async () => { await i18n.changeLanguage('de-DE'); });
  expect(screen.queryByText(/API unavailable/)).toBeNull();
  expect(screen.getAllByText(/· API nicht erreichbar/).length).toBeGreaterThan(0);
});
