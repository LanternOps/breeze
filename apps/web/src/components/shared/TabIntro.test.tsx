/** One title per area, above its tabs: the strip draws it, and no page below draws another. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '@/lib/i18n';
import AlertsTabStrip from '../alerts/AlertsTabStrip';
import AutomationsTabStrip from '../automations/AutomationsTabStrip';
import { TabIntro } from './TabIntro';

vi.mock('../../hooks/useMlFeatureFlags', () => ({ useMlFeatureFlags: () => ({ isDisabled: () => false }) }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(async () => new Response('{}')),
  useAuthStore: Object.assign((select: (s: { user: null }) => unknown) => select({ user: null }), { getState: () => ({ tokens: null }) }),
}));

it.each([
  ['Alerts', <AlertsTabStrip key="a" currentPath="/alerts/delivery" />],
  ['Automations', <AutomationsTabStrip key="b" currentPath="/jobs" />],
])('%s stands above its tabs, as in the menu, whichever is open', (name, strip) => {
  render(strip);
  const title = screen.getByRole('heading', { level: 1, name });
  expect(title.compareDocumentPosition(screen.getByRole('navigation')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getAllByRole('heading')).toHaveLength(1);
});

it.each([
  'components/alerts/AlertsPage.tsx',
  'components/alerts/DeliveryPage.tsx',
  'components/monitoring/MonitorsListPage.tsx',
  'components/automations/AutomationsPage.tsx',
  'components/flows/FlowsPage.tsx',
  'pages/alerts/correlations.astro',
  'pages/alerts/delivery.astro',
])('%s draws no title of its own, and nothing above the tabs', (file) => {
  const source = readFileSync(resolve(__dirname, '../..', file), 'utf8');
  expect(source).not.toMatch(/<h1|<PageHeader|<Breadcrumbs/);
});

it('says what the tab holds, with its actions beside it', () => {
  render(<TabIntro testId="intro" actions={<button type="button">New</button>}>Jobs that run by themselves.</TabIntro>);
  expect(screen.getByTestId('intro')).toHaveTextContent('Jobs that run by themselves.New');
  expect(screen.queryByRole('heading')).toBeNull();
});
