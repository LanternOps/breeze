/**
 * The group list response carries `description` and `evaluation` (#13184 C1,
 * C2). The page's row parser (`normalizeGroup`) must keep them: a parser that
 * lists fields explicitly drops new ones without a sound.
 */
import '@/lib/i18n';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';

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
  mockFetch.mockImplementation(async (url) => {
    const path = String(url).split('?')[0];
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
});
