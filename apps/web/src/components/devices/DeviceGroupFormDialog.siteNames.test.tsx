import '@/lib/i18n';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { DeviceGroupFormDialog } from './DeviceGroupFormDialog';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/stores/auth')>(),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({ preview: null, loading: false, error: null, refresh: vi.fn() }),
}));

const mockFetch = vi.mocked(fetchWithAuth);
const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
const siteRule = (operator: string, value: unknown): FilterConditionGroup =>
  ({ operator: 'AND', conditions: [{ field: 'siteId', operator, value }] }) as FilterConditionGroup;

function serve(save?: () => Response) {
  mockFetch.mockImplementation(async (url, options) => {
    if (options?.method === 'POST') return save ? save() : response({ data: { id: 'g', name: 'G' } }, 201);
    if (String(url).startsWith('/orgs/sites')) {
      return response({ data: [
        { id: 'site-1', orgId: 'org-1', name: 'Head office' },
        { id: 'site-2', orgId: 'org-1', name: 'Warehouse' },
      ] });
    }
    return response({ data: [], total: 0 });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    user: { canManagePartnerWide: true } as never,
    tokens: { accessToken: `x.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'partner-1' }))}.x` } as never,
  });
  useOrgStore.setState({
    currentOrgId: 'org-1', allOrgs: false, organizationsLoaded: true,
    organizations: [{ id: 'org-1', partnerId: 'partner-1', name: 'Customer One' } as never],
  });
  useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'loaded' as never });
});

describe('DeviceGroupFormDialog site conditions', () => {
  it("an org group form lists the owner organization's sites by name for a Site condition", async () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1" devices={[]}
      initialFilter={siteRule('equals', '')} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();

    expect(await screen.findByRole('option', { name: 'Warehouse' })).toBeInTheDocument();
    expect(screen.queryByTestId('value-text-input')).not.toBeInTheDocument();
    expect(mockFetch.mock.calls.some(([url]) => String(url).startsWith('/orgs/sites') && String(url).includes('orgId=org-1'))).toBe(true);
  });

  it('a partner-wide form keeps Site as typed ids', async () => {
    serve();
    render(<DeviceGroupFormDialog open mode="create" partnerOnly devices={[]}
      initialFilter={siteRule('equals', '')} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();

    expect(screen.getByTestId('value-text-input')).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Warehouse' })).not.toBeInTheDocument();
  });

  it("shows the server's empty-exclusion message when the save is refused", async () => {
    serve(() => response({ error: 'Choose at least one site to exclude' }, 400));
    render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1" devices={[]}
      initialFilter={siteRule('notIn', ['site-1'])} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await screen.findByText('Head office');
    await userEvent.type(screen.getByTestId('group-name-input'), 'Not head office');
    await userEvent.click(screen.getByTestId('group-form-submit'));

    await waitFor(() => expect(screen.getByTestId('group-form-error')).toHaveTextContent('Choose at least one site to exclude'));
  });

  it('keeps typed ids when the site list cannot be read', async () => {
    mockFetch.mockImplementation(async (url) => String(url).startsWith('/orgs/sites')
      ? response({ error: 'no' }, 403) : response({ data: [], total: 0 }));
    render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1" devices={[]}
      initialFilter={siteRule('equals', 'site-1')} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    await waitFor(() => expect(mockFetch.mock.calls.some(([u]) => String(u).startsWith('/orgs/sites'))).toBe(true));
    expect(screen.getByTestId('value-text-input')).toHaveValue('site-1');
  });

  it('reads every page of the sites list', async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s-${i}`, name: `Site ${i}` }));
    mockFetch.mockImplementation(async (url) => {
      const u = String(url);
      if (u.startsWith('/orgs/sites')) return response({ data: u.includes('page=1') ? page(100) : [{ id: 'last', name: 'Last site' }] });
      return response({ data: [], total: 0 });
    });
    render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1" devices={[]}
      initialFilter={siteRule('equals', '')} onClose={vi.fn()} onSaved={vi.fn()} />);
    await settle();
    expect(await screen.findByRole('option', { name: 'Last site' })).toBeInTheDocument();
  });
});
