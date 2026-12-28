// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: null }), registerOrgIdProvider: vi.fn() }));
vi.mock('../../stores/orgStore', () => {
  const read = () => ({ currentOrgId: null, organizations: [] });
  return { useOrgStore: Object.assign(read, { getState: read }) };
});

import PatchesPage from './PatchesPage';
import { fetchWithAuth } from '../../stores/auth';

it('the page is drawn on the server, where there is no window', () => {
  expect(typeof window).toBe('undefined');
  expect(renderToString(<PatchesPage />)).toContain('Patch');
  expect(vi.mocked(fetchWithAuth)).not.toHaveBeenCalled();
});
