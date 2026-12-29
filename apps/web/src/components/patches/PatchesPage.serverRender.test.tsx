import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }), registerOrgIdProvider: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});

import PatchesPage from './PatchesPage';
import { fetchWithAuth } from '../../stores/auth';

afterEach(() => vi.unstubAllGlobals());

it('the page is drawn on the server, where there is no window, address or storage', () => {
  // The shared set-up needs a window, so this file cannot run in the node environment: it takes the browser away instead.
  for (const name of ['window', 'document', 'location', 'history', 'localStorage', 'sessionStorage', 'navigator']) vi.stubGlobal(name, undefined);
  expect(renderToString(<PatchesPage />)).toContain('patch-tab-patches');
  expect(vi.mocked(fetchWithAuth)).not.toHaveBeenCalled();
});
