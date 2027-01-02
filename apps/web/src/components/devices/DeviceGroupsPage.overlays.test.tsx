import '@/lib/i18n';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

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
const json = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

const LIST: Record<string, unknown> = {
  '/device-groups': {
    data: [
      { id: 'group-1', name: 'Servers', type: 'static', deviceCount: 0, deviceIds: [] },
      { id: 'group-2', name: 'Workstations', type: 'static', deviceCount: 0, deviceIds: [] },
    ],
    total: 2,
  },
  '/devices': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/orgs/sites': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/policies': { data: [], pagination: { page: 1, limit: 50, total: 0 } },
  '/configuration-policies': { data: [{ id: 'p1', name: 'Baseline' }], pagination: { page: 1, limit: 100, total: 1 } },
  '/scripts': { data: [{ id: 'script-1', name: 'Restart service' }], pagination: { page: 1, limit: 50, total: 1 } },
  '/scripts/group-target/preview': {
    data: {
      count: 1, previewDigest: 'a'.repeat(64), maxTargets: 500, outsideSites: 0, osTypes: ['linux'],
      organizations: [{ orgId: 'org-1', count: 1 }],
      groups: [{ groupId: 'group-1', count: 1, refused: false, execution: { source: 'members', memberCount: 1 } }],
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockImplementation(async (url: string) => {
    const path = url.split('?')[0]!;
    if (path.endsWith('/devices') && path.startsWith('/device-groups/')) return json({ data: [{ deviceId: 'd1', osType: 'linux' }], total: 1 });
    if (path in LIST) return json(LIST[path]);
    return json({ error: 'Not Found', path }, 404);
  });
});

describe('DeviceGroupsPage overlays use shared dialogs (#13450)', () => {
  it('delete renders in a role=dialog ConfirmDialog and Escape closes it', async () => {
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]!);
    const body = await screen.findByTestId('delete-group-dialog');
    expect(body.closest('[role="dialog"]')).not.toBeNull();
    expect(screen.getByTestId('delete-group-confirm')).toBeInTheDocument();
    expect(within(body).getByLabelText(/reassign/i)).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('delete-group-dialog')).not.toBeInTheDocument());
  });

  it('run script opens the shared script dialog', async () => {
    useAuthStore.setState({ user: { permissions: [{ resource: '*', action: '*' }] } as never });
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(await screen.findByTestId('groups-run-script'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName(/select script/i);
    expect(await within(dialog).findByTestId('script-picker-row-script-1')).toBeInTheDocument();
  });

  it('bulk apply policy renders in a labelled role=dialog', async () => {
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getAllByRole('checkbox')[0]!);
    fireEvent.click(await screen.findByRole('button', { name: /^apply configuration policy$/i }));
    const body = await screen.findByTestId('bulk-policy-dialog');
    const dialog = body.closest('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog).toHaveAccessibleName(/apply configuration policy to groups/i);
    expect(within(body).getByLabelText(/^configuration policy$/i)).toBeInTheDocument();
  });
});
