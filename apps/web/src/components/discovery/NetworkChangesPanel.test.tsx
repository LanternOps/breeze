import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import NetworkChangesPanel from './NetworkChangesPanel';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('./NetworkChangeDetailModal', () => ({
  default: () => null
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body
  } as unknown as Response;
}

function errorResponse(body: unknown, status = 500): Response {
  return {
    ok: false,
    status,
    json: async () => body
  } as unknown as Response;
}

type AlertSettingsSeed = {
  enabled?: boolean;
  alertOnNew?: boolean;
  alertOnChanged?: boolean;
  alertOnDisappeared?: boolean;
};

type ProfileSeed = {
  id: string;
  name: string;
  siteId?: string;
  alertSettings?: AlertSettingsSeed | null;
};

// A profile that actually records changes: master switch on + a recording toggle.
const RECORDING: AlertSettingsSeed = { enabled: true, alertOnNew: true };

function mockEndpoints(options: { profiles?: ProfileSeed[]; changes?: unknown[]; devices?: unknown[]; profilesError?: boolean }) {
  fetchWithAuthMock.mockImplementation((url: string) => {
    if (url.startsWith('/discovery/profiles')) {
      if (options.profilesError) {
        return Promise.resolve(errorResponse({ error: 'Profile metadata unavailable' }));
      }
      return Promise.resolve(jsonResponse({ data: options.profiles }));
    }
    if (url.startsWith('/devices/options?')) {
      return Promise.resolve(jsonResponse({ data: options.devices ?? [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } }));
    }
    if (url.startsWith('/network/changes')) {
      return Promise.resolve(jsonResponse({ data: options.changes ?? [] }));
    }
    return Promise.resolve(jsonResponse({ data: [] }));
  });
}

const baseProps = {
  currentOrgId: 'org-1',
  currentSiteId: null,
  siteOptions: [
    { id: 'site-1', name: 'Site One' },
    { id: 'site-2', name: 'Site Two' }
  ],
  timezone: 'UTC'
};

// ResponsiveTable renders both the desktop table and the mobile cards in jsdom.
function desktop() {
  return within(screen.getByTestId('responsive-table-desktop'));
}

async function selectProfile(profileId: string) {
  act(() => { window.location.hash = `#changes&changes.profile=${profileId}`; });
}

async function selectSite(siteId: string) {
  const select = screen.getByLabelText('Site') as HTMLSelectElement;
  fireEvent.change(select, { target: { value: siteId } });
}

describe('NetworkChangesPanel empty state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('shows the prerequisite hint when no loaded profile records changes', async () => {
    mockEndpoints({
      profiles: [{ id: 'p1', name: 'HQ sweep', alertSettings: { enabled: false } }],
      changes: []
    });

    render(<NetworkChangesPanel {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('changes-alerting-hint')).toBeInTheDocument();
    });
    expect(
      screen.queryByText('No change events match the selected filters.')
    ).not.toBeInTheDocument();
  });

  it('treats a missing alertSettings object as not recording', async () => {
    mockEndpoints({
      profiles: [{ id: 'p1', name: 'HQ sweep' }],
      changes: []
    });

    render(<NetworkChangesPanel {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('changes-alerting-hint')).toBeInTheDocument();
    });
  });

  it('treats master-enabled-but-all-sub-toggles-off as not recording', async () => {
    mockEndpoints({
      profiles: [{
        id: 'p1',
        name: 'HQ sweep',
        alertSettings: {
          enabled: true,
          alertOnNew: false,
          alertOnChanged: false,
          alertOnDisappeared: false
        }
      }],
      changes: []
    });

    render(<NetworkChangesPanel {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByTestId('changes-alerting-hint')).toBeInTheDocument();
    });
  });

  it('shows the generic empty state when at least one profile records changes', async () => {
    mockEndpoints({
      profiles: [
        { id: 'p1', name: 'HQ sweep', alertSettings: { enabled: false } },
        { id: 'p2', name: 'Branch sweep', alertSettings: RECORDING }
      ],
      changes: []
    });

    render(<NetworkChangesPanel {...baseProps} />);

    await waitFor(() => {
      expect(
        screen.getByText('No unacknowledged change events.')
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId('changes-alerting-hint')).not.toBeInTheDocument();
  });

  it('shows the profile-named hint when a selected profile does not record changes', async () => {
    mockEndpoints({
      profiles: [
        { id: 'p1', name: 'HQ sweep', alertSettings: { enabled: false } },
        { id: 'p2', name: 'Branch sweep', alertSettings: RECORDING }
      ],
      changes: []
    });

    render(<NetworkChangesPanel {...baseProps} />);

    // With p2 recording, the default 'all' view shows the generic message.
    await waitFor(() => {
      expect(
        screen.getByText('No unacknowledged change events.')
      ).toBeInTheDocument();
    });

    await selectProfile('p1');

    await waitFor(() => {
      expect(screen.getByTestId('changes-alerting-hint')).toBeInTheDocument();
    });
    // Names the specific profile, not the generic copy.
    expect(within(screen.getByTestId('changes-alerting-hint')).getByText(/HQ sweep/)).toBeInTheDocument();
  });

  it('shows the generic empty state when a selected profile records changes', async () => {
    mockEndpoints({
      profiles: [
        { id: 'p1', name: 'HQ sweep', alertSettings: { enabled: false } },
        { id: 'p2', name: 'Branch sweep', alertSettings: RECORDING }
      ],
      changes: []
    });

    render(<NetworkChangesPanel {...baseProps} />);
    expect(await screen.findByText('No unacknowledged change events.')).toBeInTheDocument();

    await selectProfile('p2');

    await waitFor(() => {
      expect(
        screen.getByText('No change events match the selected filters.')
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId('changes-alerting-hint')).not.toBeInTheDocument();
  });

  it('scopes the all-disabled hint to the active site filter', async () => {
    mockEndpoints({
      profiles: [
        { id: 'p1', name: 'Site1 sweep', siteId: 'site-1', alertSettings: { enabled: false } },
        { id: 'p2', name: 'Site2 sweep', siteId: 'site-2', alertSettings: RECORDING }
      ],
      changes: []
    });

    render(<NetworkChangesPanel {...baseProps} />);

    // 'all' sites + one recording profile → generic message.
    await waitFor(() => {
      expect(
        screen.getByText('No unacknowledged change events.')
      ).toBeInTheDocument();
    });

    // Narrow to site-1, whose only profile is disabled → hint appears.
    await selectSite('site-1');

    await waitFor(() => {
      expect(screen.getByTestId('changes-alerting-hint')).toBeInTheDocument();
    });
  });

  it('does not show the setup prompt when profile metadata fails to load', async () => {
    mockEndpoints({ profilesError: true, changes: [] });

    render(<NetworkChangesPanel {...baseProps} />);

    await waitFor(() => {
      expect(screen.getByText('Profile metadata unavailable')).toBeInTheDocument();
    });
    expect(screen.getByText('No unacknowledged change events.')).toBeInTheDocument();
    expect(screen.queryByTestId('changes-no-profiles-hint')).not.toBeInTheDocument();
    expect(screen.queryByTestId('changes-alerting-hint')).not.toBeInTheDocument();
  });

  it('does not flash the generic empty state before the profiles fetch settles', async () => {
    // Profiles are deferred so the changes fetch resolves (empty) first — the
    // race that previously flashed the generic message before the setup CTA.
    let resolveProfiles!: (response: Response) => void;
    const profilesPromise = new Promise<Response>((resolve) => {
      resolveProfiles = resolve;
    });

    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.startsWith('/discovery/profiles')) {
        return profilesPromise;
      }
      if (url.startsWith('/devices/options?')) {
        return Promise.resolve(jsonResponse({ data: [], page: { nextCursor: null, returned: 0, total: 0, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' } }));
      }
      if (url.startsWith('/network/changes')) {
        return Promise.resolve(jsonResponse({ data: [] }));
      }
      return Promise.resolve(jsonResponse({ data: [] }));
    });

    render(<NetworkChangesPanel {...baseProps} />);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(expect.stringContaining('/network/changes'));
    });
    // Flush the changes-fetch resolution microtasks; profiles stay pending.
    await act(async () => {});

    // Changes settled empty + profiles still in flight → keep the loading state,
    // never the generic message and never the setup CTA.
    expect(await screen.findByTestId('network-changes-state-loading')).toBeInTheDocument();
    expect(
      screen.queryByText('No change events match the selected filters.')
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId('changes-no-profiles-hint')).not.toBeInTheDocument();

    // Profiles resolve empty → the setup CTA replaces the loading state.
    await act(async () => {
      resolveProfiles(jsonResponse({ data: [] }));
    });

    await waitFor(() => {
      expect(screen.getByTestId('changes-no-profiles-hint')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('network-changes-state-loading')).not.toBeInTheDocument();
    // Changes stay when their profile is deleted, so the acknowledged ones are offered here too.
    expect(within(screen.getByTestId('changes-no-profiles-hint')).getByRole('button', { name: 'Show acknowledged too' })).toBeInTheDocument();
  });

  it('shows a setup prompt when no discovery profiles exist', async () => {
    mockEndpoints({ profiles: [], changes: [] });

    render(<NetworkChangesPanel {...baseProps} />);

    await waitFor(() => {
      expect(
        screen.getByTestId('changes-no-profiles-hint')
      ).toBeInTheDocument();
    });
    expect(screen.getByText('Set up a network discovery profile to start tracking changes.')).toBeInTheDocument();
    expect(screen.queryByText('No change events match the selected filters.')).not.toBeInTheDocument();
    expect(screen.queryByTestId('changes-alerting-hint')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('changes-create-profile'));
    expect(window.location.hash).toBe('#profiles');
  });
});
import '@/lib/i18n';

describe('NetworkChangesPanel linked device', () => {
  const change = {
    id: 'change-1',
    orgId: 'org-1',
    siteId: 'site-1',
    eventType: 'new_device',
    ipAddress: '192.0.2.10',
    detectedAt: '2026-02-08T10:00:00.000Z',
    createdAt: '2026-02-08T10:00:00.000Z',
    acknowledged: false
  };

  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('links the linked device to its record in the table and the cards', async () => {
    mockEndpoints({ profiles: [], changes: [{ ...change, linkedDeviceId: 'dev-1' }] });
    render(<NetworkChangesPanel {...baseProps} />);
    await screen.findByTestId('responsive-table-desktop');

    // The id stands in for the name while the device lookup has no match.
    const link = await desktop().findByRole('link', { name: 'dev-1' });
    expect(link).toHaveAttribute('href', '/devices/dev-1');
    expect(
      within(screen.getByTestId('responsive-table-cards')).getByRole('link', { name: 'dev-1' })
    ).toHaveAttribute('href', '/devices/dev-1');
  });

  it('names the linked device by its display name with the hostname under it (#14760)', async () => {
    mockEndpoints({
      profiles: [],
      changes: [
        { ...change, linkedDeviceId: 'dev-1' },
        { ...change, id: 'change-blank', linkedDeviceId: 'dev-2' },
      ],
      devices: [
        { id: 'dev-1', hostname: 'fd-01', displayName: 'Front desk', osType: 'linux', status: 'online', siteId: null, siteName: null },
        { id: 'dev-2', hostname: 'fd-02', displayName: '', osType: 'linux', status: 'online', siteId: null, siteName: null },
      ],
    });
    render(<NetworkChangesPanel {...baseProps} />);
    await screen.findByTestId('responsive-table-desktop');
    expect(await desktop().findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/dev-1');
    expect(desktop().getByText('fd-01')).toHaveAttribute('title', 'fd-01');
    expect(desktop().getByRole('link', { name: 'fd-02' })).toHaveAttribute('href', '/devices/dev-2');
  });

  it('links a change to its network asset by its name, or by its address when it has none', async () => {
    mockEndpoints({
      profiles: [],
      changes: [
        { ...change, id: 'c-1', hostname: 'printer-1', ipAddress: '192.0.2.10', assetId: 'asset-1' },
        { ...change, id: 'c-2', hostname: null, ipAddress: '192.0.2.11', assetId: 'asset-2' },
        { ...change, id: 'c-3', hostname: 'taken-over', ipAddress: '192.0.2.12', assetId: null },
      ],
    });
    render(<NetworkChangesPanel {...baseProps} />);
    await screen.findByTestId('responsive-table-desktop');
    for (const surface of ['responsive-table-desktop', 'responsive-table-cards']) {
      const view = within(screen.getByTestId(surface));
      expect(await view.findByRole('link', { name: 'printer-1' })).toHaveAttribute('href', '/devices/network/asset-1');
      expect(view.getByRole('link', { name: '192.0.2.11' })).toHaveAttribute('href', '/devices/network/asset-2');
      expect(view.getByText(/taken-over/)).toBeInTheDocument();
      expect(view.queryByRole('link', { name: /taken-over|192\.0\.2\.12/ })).not.toBeInTheDocument();
    }
  });

  it('keeps plain text for a change with no linked device', async () => {
    mockEndpoints({ profiles: [], changes: [{ ...change, linkedDeviceId: null }] });
    render(<NetworkChangesPanel {...baseProps} />);
    await screen.findByTestId('responsive-table-desktop');

    expect(await desktop().findByText('Not linked')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('NetworkChangesPanel site from the hash (#14519)', () => {
  const changeUrls = () =>
    fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/network/changes'));

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    mockEndpoints({ profiles: [], changes: [] });
  });

  it('seeds the site dropdown from the hash', async () => {
    render(<NetworkChangesPanel {...baseProps} siteId="site-2" onSiteChange={vi.fn()} />);
    expect((screen.getByLabelText('Site') as HTMLSelectElement).value).toBe('site-2');
    await waitFor(() => expect(changeUrls().length).toBeGreaterThan(0));
    expect(changeUrls().every((url) => url.includes('siteId=site-2'))).toBe(true);
  });

  it('changing the dropdown writes the hash', async () => {
    const onSiteChange = vi.fn();
    render(<NetworkChangesPanel {...baseProps} siteId="site-2" onSiteChange={onSiteChange} />);
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'site-1' } });
    expect(onSiteChange).toHaveBeenCalledWith('site-1');
    fireEvent.change(screen.getByLabelText('Site'), { target: { value: 'all' } });
    expect(onSiteChange).toHaveBeenLastCalledWith(null);
  });

  it('reads nothing while the page holds reads', async () => {
    const { rerender } = render(<NetworkChangesPanel {...baseProps} siteId="site-2" onSiteChange={vi.fn()} readsHeld />);
    await act(async () => {});
    expect(fetchWithAuthMock).not.toHaveBeenCalled();

    rerender(<NetworkChangesPanel {...baseProps} siteId="site-2" onSiteChange={vi.fn()} readsHeld={false} />);
    await waitFor(() => expect(changeUrls().length).toBeGreaterThan(0));
    expect(changeUrls().every((url) => url.includes('siteId=site-2'))).toBe(true);
  });

  it('an answer for the previous site does not land once the page holds reads', async () => {
    let answer: (r: Response) => void = () => {};
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.startsWith('/network/changes')) return new Promise<Response>((resolve) => { answer = resolve; });
      return Promise.resolve(jsonResponse({ data: [] }));
    });
    const { rerender } = render(<NetworkChangesPanel {...baseProps} siteId="site-2" onSiteChange={vi.fn()} />);
    await waitFor(() => expect(changeUrls().length).toBe(1));

    rerender(<NetworkChangesPanel {...baseProps} siteId="site-1" onSiteChange={vi.fn()} readsHeld />);
    await act(async () => answer(jsonResponse({ data: [{ id: 'evt-stale', orgId: 'org-1', siteId: 'site-2', eventType: 'new_device', ipAddress: '192.0.2.10', detectedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', acknowledged: false }] })));

    expect(screen.queryByText('192.0.2.10')).not.toBeInTheDocument();
  });

  it('shows no rows from the previous filter while the page holds reads', async () => {
    const row = { id: 'evt-1', orgId: 'org-1', siteId: 'site-2', eventType: 'new_device', ipAddress: '192.0.2.20', detectedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z', acknowledged: false };
    mockEndpoints({ profiles: [], changes: [row] });
    const { rerender } = render(<NetworkChangesPanel {...baseProps} siteId="site-2" onSiteChange={vi.fn()} />);
    expect((await screen.findAllByText('192.0.2.20')).length).toBeGreaterThan(0);

    rerender(<NetworkChangesPanel {...baseProps} siteId="site-1" onSiteChange={vi.fn()} readsHeld />);
    await waitFor(() => expect(screen.queryByText('192.0.2.20')).not.toBeInTheDocument());
  });
});
