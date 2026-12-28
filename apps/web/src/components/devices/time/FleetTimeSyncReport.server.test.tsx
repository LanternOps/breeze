import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
import FleetTimeSyncReport from './FleetTimeSyncReport';

afterEach(() => vi.unstubAllGlobals());

it('renders on the server, where there is no window, document, address or storage', () => {
  for (const name of ['window', 'document', 'location', 'history', 'localStorage', 'sessionStorage'])
    vi.stubGlobal(name, undefined);
  const html = renderToString(<FleetTimeSyncReport />);
  expect(html).toContain('data-testid="time-search"');
  expect(html).toContain('data-testid="time-filter-removed"');
});
