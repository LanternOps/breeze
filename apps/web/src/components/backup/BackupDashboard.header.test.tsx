/** The page's title, what stands above the tabs, and the sizes of the headings below it. */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import BackupDashboard from './BackupDashboard';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';

// The tab strip shows as many tabs as fit; jsdom has no widths of its own.
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 4000 });


const ALL = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
const ONE = { ...ALL, scope: 'org', orgId: 'org-1' };
const state = vi.hoisted(() => ({ scope: null as unknown }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => state.scope, getOrgScope: () => state.scope }));
const session = vi.hoisted(() => ({ user: {} as Record<string, unknown> }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(session),
}));

beforeEach(() => {
  vi.clearAllMocks();
  window.location.hash = '';
  state.scope = ONE;
  session.user = { permissions: [{ resource: '*', action: '*' }] };
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({ data: {} })));
  useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
  useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Contoso' }] as never });
});

const title = () => screen.getByRole('heading', { level: 1, name: 'Device Backup' });
const runAll = () => screen.queryByRole('button', { name: 'Run all backups' });
const above = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

it('has one title, above the tabs, and no second one in the overview', async () => {
  render(<BackupDashboard />);
  await screen.findByRole('button', { name: 'Run all backups' });
  expect(screen.getAllByRole('heading', { level: 1 })).toEqual([title()]);
  const tabs = screen.getByTestId('backup-tabs');
  expect(above(title(), tabs)).toBe(true);
  // Inside the tab it belongs to: nothing above the tabs changes with the tab, or when the overview has loaded.
  expect(above(tabs, runAll()!)).toBe(true);
  expect(screen.getByTestId('backup-header')).toHaveTextContent(/^Device Backup$/);
  expect(screen.queryByText('Backup Overview')).toBeNull();
});

it('keeps the title on another tab, where Run all backups is not on offer', async () => {
  render(<BackupDashboard />);
  await screen.findByRole('button', { name: 'Run all backups' });
  fireEvent.click(screen.getByRole('tab', { name: /Snapshots/ }));
  expect(title()).toBeInTheDocument();
  expect(runAll()).toBeNull();
});

it('has tabs that name the open one and its content, and that the arrow keys move through (SF4)', async () => {
  render(<BackupDashboard />);
  await screen.findByRole('button', { name: 'Run all backups' });
  expect(screen.getByRole('tablist', { name: 'Device Backup' })).toBeInTheDocument();
  const overview = screen.getByRole('tab', { name: 'Overview' });
  expect(overview).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByRole('tabpanel', { name: 'Overview' })).toContainElement(runAll());
  fireEvent.keyDown(overview, { key: 'ArrowRight' });
  expect(screen.getByRole('tab', { name: 'Verification' })).toHaveAttribute('aria-selected', 'true');
  expect(window.location.hash).toBe('#verification');
});

it('has the title with all organizations in view, without a run that needs one of them', () => {
  state.scope = ALL;
  render(<BackupDashboard />);
  expect(above(title(), screen.getByTestId('backup-tabs'))).toBe(true);
  expect(runAll()).toBeNull();
});

it('has the title when the role may not read the page, without the button', async () => {
  session.user = { permissions: [{ resource: 'devices', action: 'read' }] };
  render(<BackupDashboard />);
  expect(await screen.findByTestId('backup-access-denied')).toBeInTheDocument();
  expect(title()).toBeInTheDocument();
  expect(runAll()).toBeNull();
});

it.each([
  ['the organizations are loading', { ready: false, status: 'loading', scope: null }],
  ['they could not be loaded', { ready: true, status: 'error', scope: null, error: 'Failed' }],
  ['there is none', { ready: true, status: 'empty', scope: null }],
])('has the title while %s', (_, scope) => {
  state.scope = { ...ALL, ...scope };
  render(<BackupDashboard />);
  expect(title()).toBeInTheDocument();
});

it('no heading below the title is drawn at its size', () => {
  const large = readdirSync(__dirname)
    .filter((file) => file.endsWith('.tsx') && !file.includes('.test.'))
    .filter((file) => /<h[2-6][^>]*\btext-(xl|2xl|3xl)\b/.test(readFileSync(join(__dirname, file), 'utf8')));
  expect(large).toEqual([]);
});
