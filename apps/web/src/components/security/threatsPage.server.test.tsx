// @vitest-environment node
// The server renders the page before the browser does, with no window and no address.
import '@/lib/i18n';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));

import { fetchWithAuth } from '@/stores/auth';
import ThreatsPage from './threats/ThreatsPage';

it('the threat list renders without a browser, and asks for nothing yet', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(<ThreatsPage />);
  expect(html).toMatch(/<h1[^>]*>.*Threats/);
  expect(fetchWithAuth).not.toHaveBeenCalled();
});
