import { render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../stores/auth';
import { topologySettingsFixture, SITE } from './topologyFixtures';
import TopologyConfiguration from './TopologyConfiguration';
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
afterEach(cleanup);
it('reflects the site recurringMonitoring capability instead of a hardcoded unavailable notice', async () => {
  const settings = topologySettingsFixture(); settings.capabilities.recurringMonitoring = { available: true, reason: null };
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(String(url).endsWith('settings') ? settings : { items: [], nextCursor: null })));
  render(<TopologyConfiguration siteId={SITE} />);
  expect(await screen.findByTestId('topology-recurring-capability')).not.toHaveTextContent(/not available/i);
  expect(screen.queryByTestId('topology-enable-recurring')).toBeNull();
});
it('read-only users inspect eligible published choices without mutation authority', async () => {
  const settings = topologySettingsFixture(); settings.permissions.canEdit = false; settings.permissions.canConfigureMonitoring = false;
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(String(url).endsWith('settings') ? settings : { items: [], nextCursor: null })));
  render(<TopologyConfiguration siteId={SITE} />);
  expect(await screen.findByTestId('topology-template-preview')).toBeDisabled();
  expect(screen.getByTestId('topology-configuration-save')).toBeDisabled();
  expect(screen.getByTestId('topology-enable-recurring')).toBeDisabled();
  expect(vi.mocked(fetchWithAuth).mock.calls.every(([, options]) => !options?.method || options.method === 'GET')).toBe(true);
});
it('writes its fields and buttons as large as the text around them', async () => {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(String(url).endsWith('settings') ? topologySettingsFixture() : { items: [], nextCursor: null })));
  render(<TopologyConfiguration siteId={SITE} />);
  await screen.findByTestId('topology-template-preview');
  const panel = screen.getByTestId('topology-configuration');
  // A button takes the size of what it stands in. A field has one of its own (@tailwindcss/forms: 16 px).
  expect(panel).toHaveClass('text-sm');
  const fields = [...panel.querySelectorAll('select, input:not([type="checkbox"])')];
  expect(fields.length).toBeGreaterThan(8);
  for (const field of fields) expect(field).toHaveClass('text-sm');
});
