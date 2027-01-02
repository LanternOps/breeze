import { i18n } from '@/lib/i18n';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: undefined, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const mockToast = vi.mocked(showToast);
const successToasts = () => mockToast.mock.calls.filter(([toast]) => toast.type === 'success');
const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

const GROUP = { id: 'group-1', name: 'Kiosks', type: 'static', deviceCount: 0, deviceIds: [] };
const DEVICES = [{ id: 'device-1', hostname: 'web-01', osType: 'windows', siteId: 'site-1' }];
const SUPPORTING: Record<string, unknown> = {
  '/devices': { data: DEVICES, pagination: { page: 1, limit: 50, total: 1 } },
  '/orgs/sites': { data: [{ id: 'site-1', name: 'HQ' }], pagination: { page: 1, limit: 50, total: 1 } },
  '/policies': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/scripts': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
};

/** `usage` answers `GET /device-groups/:id/report-usage`; a Response stands in for a failed read. */
function serve(usage: unknown, groupUsage: unknown = {}) {
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url).split('?')[0]!;
    const method = init?.method ?? 'GET';
    if (path === '/device-groups' && method === 'GET') return json({ data: [GROUP], total: 1 });
    if (path === '/device-groups/group-1/report-usage') {
      return usage && typeof usage === 'object' && 'ok' in usage ? usage as Response : json({ data: usage });
    }
    if (path === '/device-groups/group-1/usage') {
      return groupUsage && typeof groupUsage === 'object' && 'ok' in groupUsage ? groupUsage as Response : json({ data: groupUsage });
    }
    if (path === '/device-groups' && method === 'POST') return json({ data: { id: 'new-group', name: 'Cluster Hosts' } }, 201);
    if (path === '/device-groups/group-1' && method === 'DELETE') return json({ data: GROUP });
    if (/^\/device-groups\/[^/]+\/devices$/.test(path)) return json({ data: [], total: 0 });
    if (path in SUPPORTING) return json(SUPPORTING[path]);
    return json({ error: 'Not Found' }, 404);
  });
}

async function openDelete() {
  const user = userEvent.setup();
  render(<DeviceGroupsPage />);
  await screen.findByText('Kiosks');
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  return { user, dialog: await screen.findByTestId('delete-group-dialog') };
}

beforeEach(() => {
  vi.clearAllMocks();
  // A resolved focused organization: no fleet picker, so a create proceeds.
  useOrgStore.setState({
    currentOrgId: 'org-focused',
    allOrgs: false,
    organizations: [{ id: 'org-focused', partnerId: 'p-1', name: 'Focused Org', status: 'active', createdAt: '2026-01-01T00:00:00Z' }],
    organizationsLoaded: true,
    error: null,
  });
});

describe('DeviceGroupsPage delete confirmation names the reports that use the group (#14717)', () => {
  it('a group named by two reports and a series: both counts, each with links', async () => {
    serve({
      reports: { count: 2, items: [{ id: 'r1', name: 'Kiosk inventory' }, { id: 'r2', name: 'Kiosk software' }] },
      reportSeries: { count: 1, items: [{ id: 's1', name: 'Monthly kiosks' }] },
    });
    const { dialog } = await openDelete();

    const usage = await within(dialog).findByTestId('delete-group-report-usage');
    expect(usage).toHaveTextContent(i18n.t('devices:deviceGroupsPage.reportsUsingGroup', { count: 2 }));
    expect(usage).toHaveTextContent(i18n.t('devices:deviceGroupsPage.reportSeriesUsingGroup', { count: 1 }));
    expect(within(usage).getByRole('link', { name: 'Kiosk inventory' })).toHaveAttribute('href', '/reports/r1/edit');
    expect(within(usage).getByRole('link', { name: 'Kiosk software' })).toHaveAttribute('href', '/reports/r2/edit');
    expect(within(usage).getByRole('link', { name: 'Monthly kiosks' })).toHaveAttribute('href', '/reports/series/s1');
    // The delete stays allowed.
    expect(screen.getByTestId('delete-group-confirm')).toBeEnabled();
  });

  it('says how many more when the count is above the names listed', async () => {
    serve({ reports: { count: 23, items: [{ id: 'r1', name: 'Kiosk inventory' }] } });
    const { dialog } = await openDelete();
    const usage = await within(dialog).findByTestId('delete-group-report-usage');
    expect(usage).toHaveTextContent(i18n.t('devices:deviceGroupsPage.reportUsageMore', { count: 22 }));
  });

  it('a group named by none shows no line', async () => {
    serve({ reports: { count: 0, items: [] }, reportSeries: { count: 0, items: [] } });
    const { dialog } = await openDelete();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/device-groups/group-1/report-usage'));
    expect(within(dialog).queryByTestId('delete-group-report-usage')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('delete-group-report-usage-unavailable')).not.toBeInTheDocument();
  });

  it('a person who cannot read reports gets an answer with no counts, and sees no line', async () => {
    serve({});
    const { dialog } = await openDelete();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/device-groups/group-1/report-usage'));
    expect(within(dialog).queryByTestId('delete-group-report-usage')).not.toBeInTheDocument();
    expect(within(dialog).queryByTestId('delete-group-report-usage-unavailable')).not.toBeInTheDocument();
  });

  it('a failed read says the reports could not be checked, and the delete stays allowed', async () => {
    serve(json({ error: 'boom' }, 500));
    const { dialog } = await openDelete();
    expect(await within(dialog).findByTestId('delete-group-report-usage-unavailable'))
      .toHaveTextContent(i18n.t('devices:deviceGroupsPage.reportUsageUnavailable'));
    expect(screen.getByTestId('delete-group-confirm')).toBeEnabled();
  });
});

describe('DeviceGroupsPage delete confirmation names what else uses the group (#14313)', () => {
  const none = { count: 0, items: [] };

  it('policies, automations and group rules, each with links and what happens to them', async () => {
    serve({}, {
      policies: { count: 1, items: [{ id: 'p1', name: 'Kiosk policy' }] },
      automations: { count: 1, items: [{ id: 'a1', name: 'Reboot kiosks' }] },
      groups: { count: 1, items: [{ id: 'g2', name: 'All but kiosks' }] },
    });
    const { dialog } = await openDelete();
    const usage = await within(dialog).findByTestId('delete-group-usage');
    expect(within(usage).getByRole('link', { name: 'Kiosk policy' })).toHaveAttribute('href', '/configuration-policies/p1');
    expect(within(usage).getByRole('link', { name: 'Reboot kiosks' })).toHaveAttribute('href', '/jobs/a1');
    expect(within(usage).getByRole('link', { name: 'All but kiosks' })).toHaveAttribute('href', '/devices/groups#edit=g2');
    expect(usage).toHaveTextContent(i18n.t('devices:deviceGroupsPage.usagePolicyRemoved'));
    expect(usage).toHaveTextContent(i18n.t('devices:deviceGroupsPage.usageKeepsGroup'));
    expect(screen.getByTestId('delete-group-confirm')).toBeEnabled();
  });

  it('only a policy: nothing is said about automations', async () => {
    serve({}, { policies: { count: 1, items: [{ id: 'p1', name: 'Kiosk policy' }] }, automations: none, groups: none });
    const { dialog } = await openDelete();
    const usage = await within(dialog).findByTestId('delete-group-usage');
    expect(usage).not.toHaveTextContent(i18n.t('devices:deviceGroupsPage.usageKeepsGroup'));
  });

  it('a group that nothing uses shows no line; a failed read says so and the delete stays allowed', async () => {
    serve({}, { policies: none, automations: none, groups: none });
    const first = await openDelete();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledWith('/device-groups/group-1/usage'));
    expect(within(first.dialog).queryByTestId('delete-group-usage')).not.toBeInTheDocument();
    cleanup();
    serve({}, json({ error: 'boom' }, 500));
    const second = await openDelete();
    expect(await within(second.dialog).findByTestId('delete-group-usage-unavailable')).toBeInTheDocument();
    expect(screen.getByTestId('delete-group-confirm')).toBeEnabled();
  });
});

describe('DeviceGroupsPage create and delete confirm with a toast (#14316)', () => {
  it('a delete that succeeds shows a success toast', async () => {
    serve({});
    const { user } = await openDelete();
    await user.click(screen.getByTestId('delete-group-confirm'));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: i18n.t('devices:deviceGroupsPage.groupDeleted', { name: 'Kiosks' }),
    })));
    expect(successToasts()).toHaveLength(1);
  });

  it('a create that succeeds shows a success toast', async () => {
    serve({});
    const user = userEvent.setup();
    render(<DeviceGroupsPage />);
    await screen.findByText('Kiosks');
    await user.click(screen.getByRole('button', { name: 'Create Group' }));
    await user.type(screen.getByPlaceholderText('e.g. Production Linux'), 'Cluster Hosts');
    await user.click(screen.getByRole('button', { name: 'Create group' }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: i18n.t('devices:deviceGroupsPage.groupCreated', { name: 'Cluster Hosts' }),
    })));
    expect(successToasts()).toHaveLength(1);
  });
});
