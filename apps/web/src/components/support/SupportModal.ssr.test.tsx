// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import SupportModal from './SupportModal';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: () => ({ user: null }),
}));

// The header of every page holds this window.
it.each([false, true])('renders on the server (open: %s), where there is no document', (open) => {
  expect(typeof document).toBe('undefined');
  expect(renderToString(<SupportModal open={open} onClose={() => undefined} />)).toBe('');
});
