import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryPage from './DiscoveryPage';
import { fetchWithAuth } from '../../stores/auth';
import '@/lib/i18n';

// The page with its real form: what an edit sends, for a profile made through
// the API (several communities, a schedule the form has no fields for).
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));

const orgStoreState = {
  currentOrgId: 'org-1',
  sites: [{ id: 'site-1', name: 'HQ' }, { id: 'site-2', name: 'Branch' }],
  organizations: [],
  organizationsLoaded: true,
  error: null,
  allOrgs: false,
  fetchSites: vi.fn(),
  selectOrganization: vi.fn(),
};
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) => (selector ? selector(orgStoreState) : orgStoreState),
}));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft') }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./DiscoveryJobList', () => ({ default: () => null }));
vi.mock('./DiscoveredAssetList', () => ({ default: () => null, mapAsset: vi.fn(), toDetail: vi.fn() }));
vi.mock('./NetworkTopologyMap', () => ({ default: () => null }));
vi.mock('../topology/TopologyEntry', () => ({ default: () => null }));
vi.mock('./NetworkChangesPanel', () => ({ default: () => null }));
vi.mock('./NetworkBaselinesPanel', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const MASK = '********';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const stored = {
  id: 'profile-1',
  name: 'HQ sweep',
  siteId: 'site-1',
  enabled: true,
  subnets: ['10.0.0.0/24'],
  methods: ['ping', 'snmp'],
  schedule: { type: 'manual' } as Record<string, unknown>,
  snmpCommunities: [MASK, MASK, MASK] as string[],
  snmpCredentials: null as unknown,
  alertSettings: null,
  pinnedDeviceId: null,
};

let patches: Record<string, unknown>[] = [];

async function openEditor(overrides: Partial<typeof stored> & Record<string, unknown> = {}) {
  const detail = { ...stored, ...overrides };
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'PATCH') {
      patches.push(JSON.parse(String(init.body)));
      return json(detail);
    }
    if (path === '/discovery/profiles/profile-1') return json(detail);
    if (path === '/discovery/profiles') return json({ data: [{ ...detail, snmpCommunities: undefined, snmpCredentials: undefined }] });
    return json({ data: [] });
  });
  render(<DiscoveryPage />);
  await screen.findAllByText('HQ sweep');
  fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTitle('Edit profile'));
  await screen.findByLabelText('Profile name');
  // The form fills its fields once more in an effect after it is drawn.
  await act(async () => {});
}

const rename = () => fireEvent.change(screen.getByLabelText('Profile name'), { target: { value: 'Renamed' } });
async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Update Profile' }));
  await waitFor(() => expect(patches).toHaveLength(1));
  return patches[0]!;
}

describe('DiscoveryPage: an edit sends only what was edited', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    patches = [];
    window.history.pushState({}, '', '/discovery#profiles');
  });

  it('a new name on a manual profile sends the name alone', async () => {
    await openEditor();
    expect(screen.getByLabelText('Schedule cadence')).toHaveValue('manual');
    rename();
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it.each([
    ['an interval in minutes', { type: 'interval', intervalMinutes: 45 }],
    ['an interval of five hours', { type: 'interval', intervalMinutes: 300 }],
    ['an interval over a week', { type: 'interval', intervalMinutes: 20160 }],
    ['every quarter of an hour', { type: 'cron', cron: '*/15 * * * *', timezone: 'UTC' }],
    ['weekdays', { type: 'cron', cron: '0 6 * * 1-5', timezone: 'Europe/Berlin' }],
    ['the last days of the month', { type: 'cron', cron: '0 6 31 * *' }],
    ['one month of the year', { type: 'cron', cron: '0 6 1 3 *' }],
    ['daily in a zone outside the list', { type: 'cron', cron: '30 6 * * *', timezone: 'Asia/Tokyo' }],
  ])('keeps %s as it is', async (_name, schedule) => {
    await openEditor({ schedule });
    rename();
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it('shows a schedule it has no fields for as it is stored', async () => {
    await openEditor({ schedule: { type: 'cron', cron: '*/15 * * * *', timezone: 'Asia/Tokyo' } });
    expect(screen.getByTestId('discovery-profile-stored-schedule')).toHaveTextContent('*/15 * * * *');
    expect(screen.getByTestId('discovery-profile-stored-schedule')).toHaveTextContent('Asia/Tokyo');
  });

  it('shows a stored time zone that is not in the list', async () => {
    await openEditor({ schedule: { type: 'cron', cron: '30 6 * * *', timezone: 'Asia/Tokyo' } });
    expect(screen.getByRole('button', { name: 'Timezone: Asia/Tokyo' })).toBeInTheDocument();
  });

  it('offers every time zone, and saves the one that was chosen', async () => {
    await openEditor({ schedule: { type: 'cron', cron: '30 6 * * *', timezone: 'UTC' } });
    fireEvent.click(screen.getByRole('button', { name: 'Timezone: UTC' }));
    fireEvent.change(screen.getByTestId('discovery-profile-timezone-search'), { target: { value: 'Berlin' } });
    fireEvent.click(await screen.findByTestId('discovery-profile-timezone-option-Europe/Berlin'));
    expect(await save()).toEqual({ schedule: { type: 'cron', cron: '30 06 * * *', timezone: 'Europe/Berlin' } });
  });

  it('a manual profile gets a schedule only when one is chosen', async () => {
    await openEditor();
    fireEvent.change(screen.getByLabelText('Schedule cadence'), { target: { value: 'daily' } });
    // Nothing says another zone, so a new schedule starts in the browser's own.
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    expect(await save()).toEqual({ schedule: { type: 'cron', cron: '00 02 * * *', timezone: timeZone } });
  });

  it('a scheduled profile can be made manual', async () => {
    await openEditor({ schedule: { type: 'interval', intervalMinutes: 60 } });
    fireEvent.change(screen.getByLabelText('Schedule cadence'), { target: { value: 'manual' } });
    expect(await save()).toEqual({ schedule: { type: 'manual' } });
  });

  it('says how many communities are stored, never the value or its mask', async () => {
    await openEditor();
    expect(screen.getByTestId('discovery-profile-community-stored')).toHaveTextContent('3');
    expect(document.body.innerHTML).not.toContain(MASK);
  });

  it('replaces the stored communities only when asked to, one per line', async () => {
    await openEditor();
    fireEvent.click(screen.getByTestId('discovery-profile-community-replace'));
    fireEvent.change(screen.getByLabelText(/^Community string/), { target: { value: 'one\n two \n\n' } });
    expect(await save()).toEqual({ snmpCommunities: ['one', 'two'] });
  });

  it('removes the stored communities only when asked to', async () => {
    await openEditor();
    fireEvent.click(screen.getByTestId('discovery-profile-community-remove'));
    expect(await save()).toEqual({ snmpCommunities: [] });
  });

  it('an opened and abandoned replacement keeps what is stored', async () => {
    await openEditor();
    fireEvent.click(screen.getByTestId('discovery-profile-community-replace'));
    fireEvent.click(screen.getByTestId('discovery-profile-community-keep'));
    rename();
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it('a new SNMP port keeps the rest of the stored login, also what the form has no field for', async () => {
    const snmpCredentials = {
      version: 'v3', username: 'monitor', authProtocol: 'sha256', authPassphrase: MASK, privacyPassphrase: MASK, contextName: 'core',
    };
    await openEditor({ snmpCommunities: [], snmpCredentials });
    expect(screen.getByLabelText('Auth protocol')).toHaveValue('sha256');
    expect(document.body.innerHTML).not.toContain(MASK);
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '1161' } });
    expect(await save()).toEqual({ snmpCredentials: { ...snmpCredentials, port: 1161 } });
  });

  it('names the settings it keeps and has no field for', async () => {
    await openEditor({ enabled: false, excludeIps: ['10.0.0.1'], deepScan: true, methods: ['ping', 'mdns'], snmpCredentials: [{ version: 'v2c' }] });
    const kept = screen.getByTestId('discovery-profile-kept-settings');
    expect(kept).toHaveTextContent('Excluded addresses');
    expect(kept).toHaveTextContent('Deep scan');
    expect(kept).toHaveTextContent('mdns');
    expect(kept).toHaveTextContent('Several SNMP logins');
    rename();
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it('a new subnet says that the stored SNMP secrets are needed again', async () => {
    await openEditor();
    expect(screen.queryByTestId('discovery-profile-snmp-reentry')).toBeNull();
    fireEvent.change(screen.getByLabelText('Subnets to scan'), { target: { value: '10.0.0.0/24\n10.0.1.0/24' } });
    expect(screen.getByTestId('discovery-profile-snmp-reentry')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('discovery-profile-community-replace'));
    fireEvent.change(screen.getByLabelText(/^Community string/), { target: { value: 'again' } });
    expect(screen.queryByTestId('discovery-profile-snmp-reentry')).toBeNull();
    expect(await save()).toEqual({ subnets: ['10.0.0.0/24', '10.0.1.0/24'], snmpCommunities: ['again'] });
  });

  it('a save without a change sends nothing and closes the form', async () => {
    await openEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Update Profile' }));
    await waitFor(() => expect(screen.queryByLabelText('Profile name')).toBeNull());
    expect(patches).toEqual([]);
  });

  it('does not open the form on the list row when the profile itself could not be read', async () => {
    fetchMock.mockImplementation(async (url) => String(url) === '/discovery/profiles/profile-1'
      ? json({ error: 'Profile not found' }, 404)
      : json({ data: [stored] }));
    render(<DiscoveryPage />);
    await screen.findAllByText('HQ sweep');
    fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTitle('Edit profile'));
    expect(await screen.findByText('This profile may have been deleted. Please refresh the page.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Profile name')).toBeNull();
  });

  const V3 = { version: 'v3', username: 'monitor', authProtocol: 'sha', authPassphrase: MASK };

  it.each([
    ['privacy', 'Privacy passphrase', V3, { privacyPassphrase: 'typed-one', privacyProtocol: 'aes' }],
    ['auth', 'Auth passphrase', { version: 'v3', username: 'monitor' }, { authPassphrase: 'typed-one', authProtocol: 'sha' }],
  ])('a first %s passphrase is sent with the protocol the form shows', async (_name, label, login, added) => {
    await openEditor({ snmpCommunities: [], snmpCredentials: login });
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'typed-one' } });
    expect(await save()).toEqual({ snmpCredentials: { ...login, ...added } });
  });

  it.each([
    ['the usual names', { privacyProtocol: 'aes', privacyPassphrase: MASK }],
    ['the other names', { privProtocol: 'aes', privPassword: MASK }],
  ])('a removed privacy passphrase takes its protocol along, stored under %s', async (_name, privacy) => {
    await openEditor({ snmpCommunities: [], snmpCredentials: { ...V3, ...privacy } });
    fireEvent.click(screen.getByTestId('discovery-profile-privacy-passphrase-remove'));
    expect(await save()).toEqual({ snmpCredentials: V3 });
  });

  it('says that stored communities that are kept are still tried beside a v3 login', async () => {
    await openEditor();
    expect(screen.queryByTestId('discovery-profile-communities-with-v3')).toBeNull();
    fireEvent.change(screen.getByLabelText('SNMP version'), { target: { value: 'v3' } });
    expect(screen.queryByTestId('discovery-profile-communities-with-v3')).toBeNull();
    fireEvent.click(screen.getByTestId('discovery-profile-community-keep'));
    expect(screen.getByTestId('discovery-profile-communities-with-v3')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('discovery-profile-community-remove'));
    expect(screen.queryByTestId('discovery-profile-communities-with-v3')).toBeNull();
  });

  it('a stored subnet that the form would refuse does not hold another edit', async () => {
    await openEditor({ subnets: ['10.0.0.0/8'], deepScan: true });
    rename();
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it('keeps the keyboard in the field when a stored secret is replaced or kept', async () => {
    await openEditor();
    fireEvent.click(screen.getByTestId('discovery-profile-community-replace'));
    expect(screen.getByLabelText(/communit/i)).toHaveFocus();
    fireEvent.click(screen.getByTestId('discovery-profile-community-keep'));
    expect(screen.getByTestId('discovery-profile-community-replace')).toHaveFocus();
  });
});

describe('DiscoveryPage: a half-filled profile form', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    patches = [];
    window.history.pushState({}, '', '/discovery#profiles');
  });
  const form = () => screen.queryByLabelText('Profile name');

  it('closes at once when nothing was changed', async () => {
    await openEditor();
    fireEvent.keyDown(form()!, { key: 'Escape' });
    expect(form()).toBeNull();
  });

  it.each([
    ['Escape', () => fireEvent.keyDown(form()!, { key: 'Escape' })],
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
  ])('asks before %s throws changes away', async (_way, leave) => {
    await openEditor();
    rename();
    leave();
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(form()).toHaveValue('Renamed');
    leave();
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(form()).toBeNull();
  });
});
