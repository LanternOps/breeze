/**
 * The group list response carries `description` and `evaluation` (#13184 C1,
 * C2). The page's row parser (`normalizeGroup`) must keep them: a parser that
 * lists fields explicitly drops new ones without a sound.
 */
import '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';
import { i18n } from '@/lib/i18n';
import { formatDateTime } from '@/lib/dateTimeFormat';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...await importOriginal<typeof import('@/stores/auth')>(), fetchWithAuth: vi.fn() }));
vi.mock('@/hooks/useFilterPreview', () => ({ useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }) }));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const filter = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'web' }] };
const wireGroup = {
  id: 'org-group',
  orgId: 'org-1',
  ownerScope: 'organization',
  name: 'Web servers',
  description: 'Every web server at the head office',
  type: 'dynamic',
  deviceCount: 3,
  filterConditions: filter,
  evaluation: { state: 'current', evaluatedAt: '2026-12-01T10:00:00Z', failedOrgs: 0 },
};

function serve(groups: unknown[]) {
  mockFetch.mockImplementation(async (url, init) => {
    const path = String(url).split('?')[0];
    if (init?.method === 'POST' && path.endsWith('/evaluate')) return response({ data: { evaluation: { state: 'pending', evaluatedAt: null, failedOrgs: 0 } } }, 202);
    if (path === '/device-groups') return response({ data: groups });
    return response({ data: [], total: 0 });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/devices/groups');
  useAuthStore.setState({ user: { canManagePartnerWide: false } as never, tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'organization' }))}.x` } as never });
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true, organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never] });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
});

describe('DeviceGroupsPage keeps the new group fields from the list response', () => {
  it('carries description into the edit dialog', async () => {
    serve([wireGroup]);
    render(<DeviceGroupsPage />);
    await screen.findByText('Web servers');
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByTestId('group-description-input')).toHaveValue('Every web server at the head office');
  });

  it('shows the evaluated time of an organization group and refreshes it', async () => {
    serve([wireGroup]);
    render(<DeviceGroupsPage />);
    const status = await screen.findByTestId('group-evaluation-org-group');
    expect(status).toHaveTextContent(i18n.t('devices:groupEvaluation.evaluated', { time: formatDateTime('2026-12-01T10:00:00Z') }));
    await userEvent.click(screen.getByTestId('group-refresh-org-group'));
    expect(mockFetch).toHaveBeenCalledWith('/device-groups/org-group/evaluate', expect.objectContaining({ method: 'POST' }));
    expect(await screen.findByTestId('group-evaluation-org-group')).toHaveTextContent(i18n.t('devices:groupEvaluation.evaluating'));
  });

  it('offers no evaluated time or Refresh for a static organization group', async () => {
    serve([{ ...wireGroup, type: 'static', filterConditions: null, evaluation: { state: 'current', evaluatedAt: null, failedOrgs: 0 } }]);
    render(<DeviceGroupsPage />);
    await screen.findByText('Web servers');
    expect(screen.queryByTestId('group-evaluation-org-group')).not.toBeInTheDocument();
    expect(screen.queryByTestId('group-refresh-org-group')).not.toBeInTheDocument();
  });

  it('lists the saved filters the conversion left unconverted', async () => {
    mockFetch.mockImplementation(async (url) => {
      const path = String(url).split('?')[0];
      if (path === '/device-groups') return response({ data: [wireGroup] });
      if (path === '/device-groups/unconverted-saved-filters') {
        return response({ data: [{ id: 'filter-1', orgId: 'org-1', name: 'Old filter', description: null, conditions: filter, reason: 'cycle', details: [] }] });
      }
      return response({ data: [], total: 0 });
    });
    render(<DeviceGroupsPage />);
    expect(await screen.findByTestId('unconverted-saved-filter-filter-1')).toBeInTheDocument();
  });

  it('opens "Monitor this group" from the row menu with the group chosen', async () => {
    mockFetch.mockImplementation(async (url) => {
      const path = String(url).split('?')[0];
      if (path === '/device-groups') return response({ data: [wireGroup] });
      if (path === '/groups') return response({ data: [{ id: 'org-group', name: 'Web servers', ownerScope: 'organization' }] });
      if (path === '/monitor-definitions') return response({ data: [{ id: 'm-1', name: 'Disk space', orgId: 'org-1' }] });
      return response({ data: [], total: 0 });
    });
    render(<DeviceGroupsPage />);
    await userEvent.click(await screen.findByTestId('group-actions-org-group'));
    await userEvent.click(screen.getByTestId('group-monitor-org-group'));
    expect(await screen.findByTestId('deploy-monitor-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('deploy-monitor-monitor-select')).toBeInTheDocument();
    expect(screen.getByTestId('deploy-monitor-level-select')).toHaveValue('device_group');
    expect(await screen.findByTestId('deploy-monitor-target-select')).toHaveValue('org-group');
  });

  it('re-reads the group list after a monitor is deployed to the group', async () => {
    mockFetch.mockImplementation(async (url, init) => {
      const path = String(url).split('?')[0];
      if (init?.method === 'POST' && path.endsWith('/attachments')) return response({ data: {} }, 201);
      if (path === '/device-groups') return response({ data: [wireGroup] });
      if (path === '/groups') return response({ data: [{ id: 'org-group', name: 'Web servers', ownerScope: 'organization' }] });
      if (path === '/monitor-definitions') return response({ data: [{ id: 'm-1', name: 'Disk space', orgId: 'org-1' }] });
      return response({ data: [], total: 0 });
    });
    const listReads = () => mockFetch.mock.calls.filter(([url, init]) => String(url).startsWith('/device-groups?') && (init?.method ?? 'GET') === 'GET').length;
    render(<DeviceGroupsPage />);
    await userEvent.click(await screen.findByTestId('group-actions-org-group'));
    await userEvent.click(screen.getByTestId('group-monitor-org-group'));
    const picker = await screen.findByTestId('deploy-monitor-monitor-select');
    await waitFor(() => expect(picker.querySelectorAll('option')).toHaveLength(2));
    await userEvent.selectOptions(picker, 'm-1');
    const before = listReads();
    await userEvent.click(screen.getByTestId('deploy-monitor-submit'));
    await waitFor(() => expect(screen.queryByTestId('deploy-monitor-dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(listReads()).toBe(before + 1));
  });
});
