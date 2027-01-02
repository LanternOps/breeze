/**
 * Who is offered what in Discovery. Each action asks for the permission of its
 * route: profiles and baselines devices:write, a scan and its cancel
 * devices:execute, acknowledging a change alerts:acknowledge, linking it
 * devices:write, approving and dismissing an asset devices:write. Reading all of it asks for devices:read.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryPage from './DiscoveryPage';
import { assetRow, assetSummary } from './discoveryAssetFixtures';
import { useAuthStore } from '@/stores/auth';
import { actionIn, rowAction, tableRows } from './rowActionsTestKit';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
const SITE = '11111111-1111-4111-8111-111111111111';
const orgStoreState = {
  currentOrgId: 'org-1', sites: [{ id: SITE, name: 'HQ' }],
  organizations: [], organizationsLoaded: true, error: null, allOrgs: false,
  fetchSites: vi.fn(), selectOrganization: vi.fn(),
};
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) => (selector ? selector(orgStoreState) : orgStoreState),
}));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const ROWS: Record<string, unknown[]> = {
  '/discovery/profiles': [{
    id: 'p-1', name: 'HQ sweep', siteId: SITE, enabled: true, subnets: ['10.0.0.0/24'], methods: ['ping'],
    schedule: { type: 'cron', cron: '30 6 * * *', timezone: 'UTC' },
  }],
  '/discovery/jobs': [{ id: 'j-1', profileId: 'p-1', profileName: 'HQ sweep', status: 'running', hostsScanned: 20, hostsDiscovered: 5, newAssets: 1 }],
  '/network/baselines': [{
    id: 'b-1', orgId: 'org-1', siteId: SITE, subnet: '10.9.0.0/24', knownDevices: [],
    scanSchedule: { enabled: true, intervalHours: 24, nextScanAt: null }, alertSettings: {},
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
  }],
  '/network/assets': [{ ...assetRow(1, { type: 'printer' }), name: 'printer-9' }],
  '/network/changes': [{
    id: 'c-1', orgId: 'org-1', siteId: SITE, baselineId: 'b-1', profileId: 'p-1', eventType: 'new_device', ipAddress: '10.9.0.7',
    macAddress: null, hostname: 'printer-7', acknowledged: false, detectedAt: '2026-09-01T00:00:00.000Z', createdAt: '2026-09-01T00:00:00.000Z', linkedDeviceId: null,
    previousState: null, currentState: null,
  }],
};
beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).startsWith('/network/assets/summary')) return json({ data: assetSummary() });
    const path = Object.keys(ROWS).find((key) => String(url).split('?')[0] === key);
    const rows = path ? ROWS[path]! : [];
    return json({ data: rows, pagination: { total: rows.length } });
  });
});

const signIn = (permissions: readonly string[] | undefined) => useAuthStore.setState({
  user: { id: 'u-1', permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
});
const table = () => within(screen.getByTestId('responsive-table-desktop'));
/** The tick box of the first row, once the row is there; null when it has none. */
const ticks = async (text: string) => {
  await table().findAllByText(text);
  return within(tableRows()[0]!).queryByRole('checkbox');
};
const open = async (tab: string) => {
  window.history.replaceState(null, '', `/discovery#${tab}`);
  render(<DiscoveryPage />);
  await screen.findByTestId('responsive-table-desktop');
  // The buttons for several assets come with the first tick.
  const box = screen.queryByTestId('network-assets-table-select-a1') ?? (tab === 'changes' ? await ticks('10.9.0.7') : null);
  if (box) fireEvent.click(box);
};

const inRow = (name: string) => actionIn(tableRows()[0]!, name);

/** What stands in the row for everyone, and each action with its permission. */
const TABS: Array<{ tab: string; row: string; actions: Array<[name: string, permission: string, find: () => HTMLElement | null]> }> = [
  {
    tab: 'profiles', row: 'HQ sweep',
    actions: [
      ['New profile', 'devices:write', () => screen.queryByRole('button', { name: 'New Profile' })],
      ['Edit', 'devices:write', () => inRow('Edit profile')],
      ['Delete', 'devices:write', () => inRow('Delete profile')],
      ['Run', 'devices:execute', () => table().queryByRole('button', { name: 'Run HQ sweep' })],
    ],
  },
  {
    tab: 'jobs', row: 'HQ sweep',
    actions: [['Cancel scan', 'devices:execute', () => inRow('Cancel job')]],
  },
  {
    tab: 'assets', row: 'printer-9',
    actions: [
      ['Select the page', 'devices:write', () => screen.queryByTestId('network-assets-table-select-page')],
      ['Approve selected', 'devices:write', () => screen.queryByTestId('network-assets-bulk-action-approve')],
      ['Dismiss selected', 'devices:write', () => screen.queryByTestId('network-assets-bulk-action-dismiss')],
      ['the tick boxes', 'devices:write', () => table().queryAllByRole('checkbox')[0] ?? null],
    ],
  },
  {
    tab: 'baselines', row: '10.9.0.0/24',
    actions: [
      ['Create baseline', 'devices:write', () => screen.queryByRole('button', { name: 'Create Baseline' })],
      ['Run', 'devices:write', () => inRow('Run now')],
      ['Edit', 'devices:write', () => inRow('Edit')],
      ['Delete', 'devices:write', () => inRow('Delete')],
    ],
  },
  {
    tab: 'changes', row: '10.9.0.7',
    actions: [
      ['Acknowledge', 'alerts:acknowledge', () => inRow('Acknowledge')],
      ['Acknowledge selected', 'alerts:acknowledge', () => screen.queryByTestId('network-changes-bulk-action-acknowledge')],
      ['the tick boxes', 'alerts:acknowledge', () => table().queryAllByRole('checkbox')[0] ?? null],
      ['Link', 'devices:write', () => inRow('Link')],
    ],
  },
];
const GRANTS: Array<[string, readonly string[] | undefined]> = [
  ['every permission', ['devices:read', 'devices:write', 'devices:execute', 'alerts:acknowledge']],
  ['devices:write', ['devices:read', 'devices:write']],
  ['devices:execute', ['devices:read', 'devices:execute']],
  ['alerts:acknowledge', ['devices:read', 'alerts:acknowledge']],
  ['the read permission alone', ['devices:read']],
  ['permissions not loaded yet', undefined],
];

describe.each(TABS)('Discovery, $tab', ({ tab, row, actions }) => {
  it.each(GRANTS)('%s', async (_name, permissions) => {
    signIn(permissions);
    await open(tab);
    // Every row is there to read, whoever looks.
    expect((await table().findAllByText(row)).length).toBeGreaterThan(0);
    const offered = actions.filter(([, , find]) => find() !== null).map(([name]) => name);
    expect(offered).toEqual(actions.filter(([, permission]) => permissions?.includes(permission)).map(([name]) => name));
    // A person who was never offered the action is not told off for lacking it.
    expect(screen.queryByText(/permission/i)).toBeNull();
  });
});

it('a reader opens the details of a change', async () => {
  signIn(['devices:read']);
  await open('changes');
  fireEvent.click(await table().findByRole('button', { name: 'Details' }));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getAllByText(/10\.9\.0\.7/).length).toBeGreaterThan(0);
  expect(dialog.queryByRole('button', { name: /acknowledge|link/i })).toBeNull();
});

describe('a network change', () => {
  it('Link starts at the choice of the device, Details does not', async () => {
    signIn(['devices:read', 'devices:write']);
    window.history.replaceState(null, '', '/discovery#changes');
    render(<DiscoveryPage />);
    const row = within(await screen.findByTestId('responsive-table-desktop'));
    fireEvent.click(await row.findByRole('button', { name: 'Details' }));
    const part = () => within(screen.getByRole('dialog')).getByTestId('network-change-link');
    await screen.findByRole('dialog');
    expect(part()).not.toContainElement(document.activeElement as HTMLElement);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
    fireEvent.click(rowAction('Link'));
    await screen.findByRole('dialog');
    expect(part()).toContainElement(document.activeElement as HTMLElement);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(part()).toContainElement(document.activeElement as HTMLElement);
  });
});
