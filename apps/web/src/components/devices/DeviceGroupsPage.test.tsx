import '@/lib/i18n';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import DeviceGroupsPage from './DeviceGroupsPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../stores/auth')>(),
  fetchWithAuth: vi.fn(),
  // orgStore registers an orgId provider at module load; the component now
  // pulls in orgStore via useFleetOrgOwner, so this export must exist.
  registerOrgIdProvider: vi.fn(),
}));

// The preview hook fires its own request; the page's unwrap logic is what's
// under test here, so keep it inert.
vi.mock('../../hooks/useFilterPreview', () => ({
  useFilterPreview: () => ({
    preview: null,
    loading: false,
    error: undefined,
    refresh: vi.fn(),
  }),
}));

const mockFetch = vi.mocked(fetchWithAuth);

const jsonResponse = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

/**
 * Every list endpoint this page consumes, in the envelope the API actually
 * returns — `{ data, total }` for device-groups, `{ data, pagination }` for the
 * rest. Regression guard for the blank-page bug: the page used to fall through
 * to the envelope object itself, then crash on `devices.map is not a function`.
 */
const ENVELOPE_RESPONSES: Record<string, unknown> = {
  '/device-groups': {
    data: [
      {
        id: 'group-1',
        name: 'Servers',
        description: 'All production servers',
        type: 'static',
        deviceCount: 1,
        deviceIds: ['device-1'],
      },
    ],
    total: 1,
  },
  '/devices': {
    data: [{ id: 'device-1', hostname: 'web-01', os: 'windows' }],
    pagination: { page: 1, limit: 50, total: 1 },
  },
  '/orgs/sites': {
    data: [{ id: 'site-1', name: 'HQ' }],
    pagination: { page: 1, limit: 50, total: 1 },
  },
  '/policies': {
    data: [{ id: 'policy-1', name: 'Baseline' }],
    pagination: { page: 1, limit: 50, total: 1 },
  },
  '/scripts': {
    data: [{ id: 'script-1', name: 'Restart service' }],
    pagination: { page: 1, limit: 50, total: 1 },
  },
};

const requestedPaths = () => mockFetch.mock.calls.map((call) => String(call[0]));

const orgA: Organization = {
  id: 'org-1',
  partnerId: 'p-1',
  name: 'Acme Corp',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
};
const orgB: Organization = {
  id: 'org-2',
  partnerId: 'p-1',
  name: 'Beta Inc',
  status: 'active',
  createdAt: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.clearAllMocks();
  // Non-fleet default: the picker stays hidden unless a test opts into All-orgs.
  useOrgStore.setState({
    currentOrgId: null,
    allOrgs: false,
    organizations: [],
    organizationsLoaded: false,
    error: null,
  });
  mockFetch.mockImplementation(async (url: string) => {
    const path = url.split('?')[0];
    if (path in ENVELOPE_RESPONSES) return jsonResponse(ENVELOPE_RESPONSES[path]);
    return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
  });
});

describe('DeviceGroupsPage list unwrapping', () => {
  it('renders groups from the { data, total } envelope', async () => {
    render(<DeviceGroupsPage />);

    expect(await screen.findByText('Servers')).toBeInTheDocument();
    // The card resolves member hostnames through the devices state, so this
    // also proves `/devices` was unwrapped rather than stored as the envelope.
    expect(screen.getByText('web-01')).toBeInTheDocument();
    expect(screen.queryByText(/is not a function/i)).not.toBeInTheDocument();
  });

  it('gives the "select all groups" checkbox an accessible name via its wrapping label (#7158 a11y)', async () => {
    render(<DeviceGroupsPage />);

    expect(await screen.findByRole('checkbox', { name: /select all groups/i })).toBeInTheDocument();
  });

  it('gives each per-group checkbox an accessible name', async () => {
    render(<DeviceGroupsPage />);

    expect(await screen.findByRole('checkbox', { name: 'Select group Servers' })).toBeInTheDocument();
  });

  it('fetches sites from /orgs/sites, not the non-existent /sites', async () => {
    render(<DeviceGroupsPage />);

    await waitFor(() => expect(mockFetch).toHaveBeenCalled());
    // `fetchAllSites` (#6412) appends page/limit, so match on the path rather
    // than the whole URL — the guard is still "orgs router, not a bare /sites".
    await waitFor(() =>
      expect(requestedPaths().some((url) => url.split('?')[0] === '/orgs/sites')).toBe(true),
    );
    expect(requestedPaths().some((url) => url.split('?')[0] === '/sites')).toBe(false);
  });

  it('shows the empty state when the envelope carries no groups', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      const path = url.split('?')[0];
      if (path === '/device-groups') return jsonResponse({ data: [], total: 0 });
      if (path in ENVELOPE_RESPONSES) return jsonResponse(ENVELOPE_RESPONSES[path]);
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    });

    render(<DeviceGroupsPage />);

    expect(
      await screen.findByRole('button', { name: /create your first group/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Servers')).not.toBeInTheDocument();
  });

  it('does not crash when an endpoint answers an unexpected shape', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      const path = url.split('?')[0];
      if (path === '/device-groups') return jsonResponse(ENVELOPE_RESPONSES['/device-groups']);
      // No `data` key and no plural key — must collapse to [], not be stored.
      return jsonResponse({ unexpected: true });
    });

    render(<DeviceGroupsPage />);

    expect(await screen.findByText('Servers')).toBeInTheDocument();
  });

  it('surfaces an error when the groups request fails', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      const path = url.split('?')[0];
      if (path === '/device-groups') {
        return { ok: false, status: 500, json: async () => ({}) } as unknown as Response;
      }
      return jsonResponse(ENVELOPE_RESPONSES[path] ?? { data: [] });
    });

    render(<DeviceGroupsPage />);

    expect(await screen.findByText(/failed to fetch device groups/i)).toBeInTheDocument();
  });
});

describe('DeviceGroupsPage create in All-organizations (fleet) scope', () => {
  beforeEach(() => {
    useOrgStore.setState({
      currentOrgId: null,
      allOrgs: true,
      organizations: [orgA, orgB],
      organizationsLoaded: true,
      error: null,
    });
  });

  async function openCreateModal() {
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getByRole('button', { name: 'Create Group' }));
  }

  it('shows an Organization picker and disables submit until an org is chosen', async () => {
    await openCreateModal();
    const orgOption = await screen.findByRole('option', { name: 'Acme Corp' });
    const orgSelect = orgOption.closest('select') as HTMLSelectElement;
    expect(orgSelect).toBeInTheDocument();

    const submit = screen.getByRole('button', { name: 'Create group' });
    expect(submit).toBeDisabled();
    fireEvent.change(orgSelect, { target: { value: 'org-2' } });
    expect(submit).toBeEnabled();
  });

  it('sends the chosen orgId in the create POST body', async () => {
    await openCreateModal();
    fireEvent.change(screen.getByPlaceholderText(/production linux/i), {
      target: { value: 'Fleet Group' },
    });
    const orgSelect = (await screen.findByRole('option', { name: 'Beta Inc' })).closest(
      'select',
    ) as HTMLSelectElement;
    fireEvent.change(orgSelect, { target: { value: 'org-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create group' }));

    await waitFor(() => {
      const post = mockFetch.mock.calls.find(
        (call) =>
          String(call[0]) === '/device-groups' &&
          (call[1] as RequestInit | undefined)?.method === 'POST',
      );
      expect(post).toBeTruthy();
    });
    const post = mockFetch.mock.calls.find(
      (call) =>
        String(call[0]) === '/device-groups' &&
        (call[1] as RequestInit | undefined)?.method === 'POST',
    )!;
    const body = JSON.parse(String((post[1] as RequestInit).body));
    expect(body.orgId).toBe('org-2');
  });
});

// The Devices page "Add filter → New group…" shortcut links here instead of
// running its own create modal (#9865), so the deep link must land on the same
// create dialog the "Create Group" button opens — org picker, device chooser and
// all.
describe('DeviceGroupsPage #create deep link (#9865)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/devices/groups#create');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('opens the create dialog when the page loads with #create', async () => {
    render(<DeviceGroupsPage />);

    expect(await screen.findByText('Create Device Group')).toBeInTheDocument();
  });

  it('opens the fleet-scope create dialog with the Organization picker', async () => {
    useOrgStore.setState({
      currentOrgId: null,
      allOrgs: true,
      organizations: [orgA, orgB],
      organizationsLoaded: true,
      error: null,
    });
    render(<DeviceGroupsPage />);

    expect(await screen.findByText('Create Device Group')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Beta Inc' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create group' })).toBeDisabled();
  });

  it('clears the #create hash when the dialog is closed, so a reload does not reopen it', async () => {
    render(<DeviceGroupsPage />);
    await screen.findByText('Create Device Group');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByText('Create Device Group')).not.toBeInTheDocument());
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/devices/groups');
  });

  it('puts the open dialog in the address, beside the filters there, and opens it again on a reload', async () => {
    window.history.replaceState(null, '', '/devices/groups#owner=organization');
    const { unmount } = render(<DeviceGroupsPage />);
    await screen.findByText('Servers');
    fireEvent.click(screen.getByRole('button', { name: 'Create Group' }));
    expect(window.location.hash).toBe('#create&owner=organization');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(window.location.hash).toBe('#owner=organization');
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]!);
    expect(window.location.hash).toMatch(/^#owner=organization&edit=/);
    unmount();
    render(<DeviceGroupsPage />);
    expect(await screen.findByText('Edit Device Group')).toBeInTheDocument();
  });

  it('does not open the dialog without the hash', async () => {
    window.history.replaceState(null, '', '/devices/groups');
    render(<DeviceGroupsPage />);
    await screen.findByText('Servers');

    expect(screen.queryByText('Create Device Group')).not.toBeInTheDocument();
  });
});
