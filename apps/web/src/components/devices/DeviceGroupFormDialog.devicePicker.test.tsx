import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
const settle = () => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));

const DEVICES = [
  { id: 'd1', hostname: 'DESKTOP-4F2K9', displayName: 'Front desk PC', osType: 'windows', siteId: 's1', siteName: 'HQ' },
  { id: 'd2', hostname: 'srv-files', displayName: 'srv-files', osType: 'linux', siteId: 's1', siteName: 'HQ' },
  { id: 'd3', hostname: 'lab-mac', osType: 'macos', siteId: 's1', siteName: 'HQ' },
];

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockImplementation(async () => ({ ok: true, status: 200, json: async () => ({ data: [], total: 0 }) }) as Response);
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

async function openStaticPicker() {
  render(<DeviceGroupFormDialog open mode="create" organizationOnly ownerOrgId="org-1" devices={DEVICES} onClose={vi.fn()} onSaved={vi.fn()} />);
  await settle();
  await userEvent.click(screen.getByRole('button', { name: /^Static$/i }));
}

describe('DeviceGroupFormDialog static device picker (#14316)', () => {
  it('lists the display name first with the hostname beside it only where they differ', async () => {
    await openStaticPicker();
    const front = screen.getByText('Front desk PC').closest('label') as HTMLElement;
    expect(within(front).getByText(/^DESKTOP-4F2K9 · /)).toBeInTheDocument();
    const files = screen.getByText('srv-files').closest('label') as HTMLElement;
    expect(within(files).getAllByText(/srv-files/)).toHaveLength(1);
    expect(screen.getByText('lab-mac')).toBeInTheDocument();
  });

  it('search matches the display name and the hostname', async () => {
    await openStaticPicker();
    const search = screen.getByRole('searchbox');
    await userEvent.type(search, 'front desk');
    expect(screen.getByText('Front desk PC')).toBeInTheDocument();
    expect(screen.queryByText('srv-files')).not.toBeInTheDocument();
    await userEvent.clear(search);
    await userEvent.type(search, 'desktop-4f2k9');
    expect(screen.getByText('Front desk PC')).toBeInTheDocument();
    expect(screen.queryByText('lab-mac')).not.toBeInTheDocument();
  });
});
