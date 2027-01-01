// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import SensitiveDataPage from './SensitiveDataPage';
import FindingsTab from './FindingsTab';
import PoliciesTab from './PoliciesTab';
import ScansTab from './ScansTab';

it('renders on the server, where there is no address to read', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(<SensitiveDataPage />);
  expect(html).toContain('Sensitive Data');
  expect(html).toContain('Findings');
  renderToString(<FindingsTab />);
  renderToString(<ScansTab />);
  renderToString(<PoliciesTab />);
});
