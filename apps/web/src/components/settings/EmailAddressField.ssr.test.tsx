// @vitest-environment node
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

import EmailAddressField from './EmailAddressField';

it('renders on the server, with a change that waits for its link', () => {
  expect(typeof window).toBe('undefined');
  const html = renderToString(
    <EmailAddressField
      account={{ email: 'old@example.com', pendingEmail: 'new@example.com', pendingEmailRequestedAt: '2026-12-01T10:00:00.000Z' }}
      passkeyCount={null}
      onChange={() => {}}
    />,
  );
  expect(html).toContain('The change to new@example.com is not finished');
  expect(html).toContain('Send a new link');
});
