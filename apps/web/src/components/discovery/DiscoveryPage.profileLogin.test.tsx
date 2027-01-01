import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DiscoveryPage from './DiscoveryPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import '@/lib/i18n';
import { rowAction } from './rowActionsTestKit';

// The SNMP login of a discovery profile, through the page with its real form: what a save sends, and what holds it.
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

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
vi.mock('./DiscoveryAssetsTab', () => ({ default: () => null }));
vi.mock('./NetworkTopologyMap', () => ({ default: () => null }));
vi.mock('../topology/TopologyEntry', () => ({ default: () => null }));
vi.mock('./NetworkChangesPanel', () => ({ default: () => null }));
vi.mock('./NetworkBaselinesPanel', () => ({ default: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const MASK = '********';
const READ_AT = '2026-12-01T08:00:00.000Z';
const V3 = {
  version: 'v3', username: 'monitor', authProtocol: 'sha', authPassphrase: MASK, privacyProtocol: 'aes', privacyPassphrase: MASK,
};
const V2C = { version: 'v2c', port: 161, timeout: 2000, retries: 1 };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type Body = Record<string, unknown>;
let sent: Body[] = [];
/** What GET answers now, and what a save answers. */
let detail: Body = {};
let answerSave: () => Response = () => json(detail);

async function openPage() {
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url);
    if (init?.method === 'PATCH' || init?.method === 'POST') {
      sent.push(JSON.parse(String(init.body)));
      return answerSave();
    }
    if (path === '/discovery/profiles/profile-1') return json(detail);
    if (path === '/discovery/profiles') return json({ data: [{ ...detail, snmpCommunities: undefined, snmpCredentials: undefined }] });
    return json({ data: [] });
  });
  render(<DiscoveryPage />);
  await screen.findAllByText('HQ sweep');
}

async function openEditor(overrides: Body = {}) {
  detail = {
    id: 'profile-1', name: 'HQ sweep', siteId: 'site-1', enabled: true, subnets: ['10.0.0.0/24'], methods: ['ping', 'snmp'],
    schedule: { type: 'manual' }, snmpCommunities: [MASK, MASK, MASK], snmpCredentials: null, alertSettings: null,
    pinnedDeviceId: null, updatedAt: READ_AT, ...overrides,
  };
  await openPage();
  fireEvent.click(rowAction('Edit profile'));
  await screen.findByLabelText('Profile name');
  // The form fills its fields once more in an effect after it is drawn.
  await act(async () => {});
}

const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (testId: string) => fireEvent.click(screen.getByTestId(testId));
const pressSave = () => fireEvent.click(screen.getByRole('button', { name: /^(Update|Create) Profile$/ }));
async function save(): Promise<Body> {
  pressSave();
  await waitFor(() => expect(sent).toHaveLength(1));
  // The time the profile was read has its own tests.
  const { updatedAt: _updatedAt, ...body } = sent[0]!;
  return body;
}
async function expectHeld() {
  pressSave();
  await act(async () => {});
  expect(sent).toEqual([]);
  expect(screen.getByLabelText('Profile name')).toBeInTheDocument();
}

const COMMUNITY = /^Community string/;
const NEW_SUBNETS = ['10.0.0.0/24', '10.0.1.0/24'];
const addSubnet = () => type('Subnets to scan', NEW_SUBNETS.join('\n'));

beforeEach(() => {
  vi.clearAllMocks();
  sent = [];
  answerSave = () => json(detail);
  window.history.pushState({}, '', '/discovery#profiles');
});

describe('Discovery profile: stored SNMP secrets while the SNMP method is off', () => {
  it('v2c: the section stays open for the communities that a new subnet asks for', async () => {
    await openEditor({ methods: ['ping'] });
    expect(screen.queryByTestId('discovery-snmp-settings')).toBeNull();
    addSubnet();
    press('discovery-profile-community-replace');
    expect(screen.getByTestId('discovery-profile-snmp-reentry')).toBeInTheDocument();
    type(COMMUNITY, 'typed');
    expect(screen.queryByTestId('discovery-profile-snmp-reentry')).toBeNull();
    expect(screen.getByLabelText(COMMUNITY)).toHaveValue('typed');
    expect(await save()).toEqual({ subnets: NEW_SUBNETS, snmpCommunities: ['typed'] });
  });

  it('another site asks for them as well', async () => {
    await openEditor({ methods: ['ping'] });
    type('Site', 'site-2');
    press('discovery-profile-community-replace');
    type(COMMUNITY, 'typed');
    expect(await save()).toMatchObject({ siteId: 'site-2', snmpCommunities: ['typed'] });
  });

  it.each([
    ['auth first', ['auth', 'privacy']],
    ['privacy first', ['privacy', 'auth']],
  ])('v3: both passphrases can be typed again, %s', async (_name, order) => {
    await openEditor({ methods: ['ping'], snmpCommunities: [], snmpCredentials: V3 });
    addSubnet();
    for (const which of order) {
      press(`discovery-profile-${which}-passphrase-replace`);
      type(which === 'auth' ? 'Auth passphrase' : 'Privacy passphrase', `typed-${which}`);
    }
    expect(await save()).toEqual({
      subnets: NEW_SUBNETS,
      snmpCredentials: { ...V3, authPassphrase: 'typed-auth', privacyPassphrase: 'typed-privacy' },
    });
  });

  it('only Remove removes the communities', async () => {
    await openEditor({ methods: ['ping'] });
    addSubnet();
    press('discovery-profile-community-remove');
    expect(screen.getByTestId('discovery-snmp-settings')).toHaveTextContent('What is stored will be removed when you save.');
    expect(await save()).toEqual({ subnets: NEW_SUBNETS, snmpCommunities: [] });
  });
});

describe('Discovery profile: a field opened with Replace and left empty', () => {
  it.each([
    ['community', {}, COMMUNITY],
    ['auth-passphrase', { snmpCommunities: [], snmpCredentials: V3 }, 'Auth passphrase'],
    ['privacy-passphrase', { snmpCommunities: [], snmpCredentials: V3 }, 'Privacy passphrase'],
  ])('holds the save at %s, and lets it go once the stored value is kept', async (field, profile, label) => {
    await openEditor(profile);
    press(`discovery-profile-${field}-replace`);
    expect(screen.queryByText('What is stored will be removed when you save.')).toBeNull();
    type('Profile name', 'Renamed');
    await expectHeld();
    const input = screen.getByLabelText(label);
    expect(input).toHaveFocus();
    expect(input).toHaveAccessibleDescription(/Enter a new value/);
    press(`discovery-profile-${field}-keep`);
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it('is kept when its section is closed again', async () => {
    await openEditor();
    press('discovery-profile-community-replace');
    fireEvent.click(screen.getByLabelText('SNMP Probe'));
    expect(await save()).toEqual({ methods: ['ping'] });
  });
});

describe('Discovery profile: a v1 or v2c login needs a community', () => {
  const NO_COMMUNITY = /Without a community/;
  async function expectHeldAtCommunity() {
    await expectHeld();
    const input = screen.getByLabelText(COMMUNITY);
    expect(input).toHaveFocus();
    expect(input).toHaveAccessibleDescription(NO_COMMUNITY);
  }

  it('v3 to v2c is held until a community is typed', async () => {
    await openEditor({ snmpCommunities: [], snmpCredentials: V3 });
    type('SNMP version', 'v2c');
    await expectHeldAtCommunity();
    type(COMMUNITY, 'typed');
    expect(await save()).toEqual({ snmpCommunities: ['typed'], snmpCredentials: { version: 'v2c' } });
  });

  it.each([['Port', 'port', 1161], ['Timeout (ms)', 'timeout', 3000], ['Retries', 'retries', 2]])(
    'a first %s of a profile without SNMP settings is held until a community is typed', async (label, field, value) => {
      await openEditor({ snmpCommunities: [] });
      type(label, String(value));
      await expectHeldAtCommunity();
      type(COMMUNITY, 'typed');
      expect(await save()).toEqual({ snmpCommunities: ['typed'], snmpCredentials: { version: 'v2c', [field]: value } });
    });

  it('removing the communities of a stored login is held', async () => {
    await openEditor({ snmpCredentials: V2C });
    press('discovery-profile-community-remove');
    await expectHeld();
    expect(screen.getByTestId('discovery-snmp-settings')).toHaveTextContent(NO_COMMUNITY);
  });

  it('switching SNMP on is held while the stored login has none', async () => {
    await openEditor({ methods: ['ping'], snmpCommunities: [], snmpCredentials: V2C });
    fireEvent.click(screen.getByLabelText('SNMP Probe'));
    await expectHeldAtCommunity();
  });

  it('a new profile is held as well', async () => {
    detail = { id: 'profile-1', name: 'HQ sweep', siteId: 'site-1', subnets: ['10.0.0.0/24'], methods: ['ping'] };
    await openPage();
    fireEvent.click(screen.getByRole('button', { name: 'New Profile' }));
    type('Profile name', 'New');
    type('Site', 'site-1');
    type('Subnets to scan', '10.0.0.0/24');
    type(COMMUNITY, '');
    await expectHeldAtCommunity();
  });

  it.each([
    ['the login is not changed', { snmpCommunities: [], snmpCredentials: V2C }, () => type('Profile name', 'Renamed'), { name: 'Renamed' }],
    ['the communities are stored', {}, () => type('Port', '1161'), { snmpCredentials: { version: 'v2c', port: 1161 } }],
    ['the login holds its own community', { snmpCommunities: [], snmpCredentials: { ...V2C, community: MASK } },
      () => type('Port', '1161'), { snmpCredentials: { ...V2C, community: MASK, port: 1161 } }],
    ['SNMP is switched off', { snmpCommunities: [], snmpCredentials: V2C },
      () => fireEvent.click(screen.getByLabelText('SNMP Probe')), { methods: ['ping'] }],
  ])('is not held when %s', async (_name, profile, edit, body) => {
    await openEditor(profile);
    edit();
    expect(await save()).toEqual(body);
  });
});

describe('Discovery profile: the size of a subnet', () => {
  const BIG = '10.0.0.0/8';

  it.each([
    ['gets another subnet', [BIG], [BIG, '192.0.2.0/24']],
    ['loses another subnet', [BIG, '192.0.2.0/24'], [BIG]],
    ['gets another large one', [BIG], [BIG, '172.16.0.0/12']],
  ])('a deep scan profile with a large stored subnet %s', async (_name, before, after) => {
    await openEditor({ deepScan: true, subnets: before, snmpCommunities: [] });
    type('Subnets to scan', after.join('\n'));
    expect(await save()).toEqual({ subnets: after });
  });

  it('a profile without deep scan is held at a new large subnet', async () => {
    await openEditor({ snmpCommunities: [] });
    type('Subnets to scan', `10.0.0.0/24\n${BIG}`);
    await expectHeld();
    expect(screen.getByText(/subnet is too large/)).toBeInTheDocument();
  });

  it('checks how a new line is written, and leaves the stored lines alone', async () => {
    await openEditor({ subnets: ['core.example.test'], snmpCommunities: [] });
    type('Subnets to scan', 'core.example.test\n10.0.0.999');
    await expectHeld();
    expect(screen.getByText(/10\.0\.0\.999/, { selector: 'p, li, span' })).toBeInTheDocument();
    expect(screen.queryByText(/"core\.example\.test"/)).toBeNull();
  });
});

describe('Discovery profile: from v2c to v3', () => {
  const WILL_GO = /removed when you save/;
  const login = {
    version: 'v3', port: 161, timeout: 2000, retries: 1, username: 'monitor', authProtocol: 'sha', authPassphrase: 'typed-auth',
    privacyProtocol: 'aes', privacyPassphrase: 'typed-privacy',
  };
  async function toV3() {
    await openEditor({ snmpCredentials: V2C });
    type('SNMP version', 'v3');
    type('Username', 'monitor');
    type('Auth passphrase', 'typed-auth');
    type('Privacy passphrase', 'typed-privacy');
  }

  it('says that the stored communities will be removed, and removes them', async () => {
    await toV3();
    expect(screen.getByTestId('discovery-profile-community-removed')).toHaveTextContent(WILL_GO);
    expect(await save()).toEqual({ snmpCommunities: [], snmpCredentials: login });
  });

  it('keeps them when the person chooses to, and says that they are still tried', async () => {
    await toV3();
    const keep = screen.getByTestId('discovery-profile-community-keep');
    expect(keep).toHaveTextContent('Keep them as well');
    fireEvent.click(keep);
    expect(screen.getByTestId('discovery-profile-communities-with-v3')).toBeInTheDocument();
    expect(await save()).toEqual({ snmpCredentials: login });
  });

  it('keeps them when the version is set back to v2c', async () => {
    await toV3();
    type('SNMP version', 'v2c');
    expect(screen.getByTestId('discovery-profile-community-stored')).toHaveTextContent('3');
    type('Profile name', 'Renamed');
    expect(await save()).toEqual({ name: 'Renamed' });
  });

  it('a community typed before the change is not sent once its field is gone', async () => {
    await openEditor({ snmpCommunities: [], snmpCredentials: V2C });
    type(COMMUNITY, 'typed');
    type('SNMP version', 'v3');
    expect(screen.queryByLabelText(COMMUNITY)).toBeNull();
    type('Username', 'monitor');
    type('Auth passphrase', 'typed-auth');
    expect(await save()).not.toHaveProperty('snmpCommunities');
  });

  it('a profile that is v3 already keeps its communities without a question', async () => {
    await openEditor({ snmpCredentials: V3 });
    expect(screen.getByTestId('discovery-profile-community-stored')).toBeInTheDocument();
    type('Port', '1161');
    expect(await save()).toEqual({ snmpCredentials: { ...V3, port: 1161 } });
  });
});

describe('Discovery profile: a v3 login without a privacy passphrase', () => {
  it('a new profile is stored without a privacy protocol', async () => {
    detail = { id: 'profile-1', name: 'HQ sweep', siteId: 'site-1', subnets: ['10.0.0.0/24'], methods: ['ping'] };
    await openPage();
    fireEvent.click(screen.getByRole('button', { name: 'New Profile' }));
    type('Profile name', 'New');
    type('Site', 'site-1');
    type('Subnets to scan', '10.0.0.0/24');
    type('SNMP version', 'v3');
    type('Username', 'monitor');
    type('Auth passphrase', 'typed-auth');
    expect((await save()).snmpCredentials).toEqual({
      version: 'v3', port: 161, timeout: 2000, retries: 1, username: 'monitor', authProtocol: 'sha', authPassphrase: 'typed-auth',
    });
  });

  it.each([
    ['the usual name', { privacyProtocol: 'aes' }],
    ['the other name', { privProtocol: 'aes' }],
  ])('an edit of the login takes a protocol without a passphrase out, stored under %s', async (_name, privacy) => {
    const { privacyProtocol: _p, privacyPassphrase: _s, ...noPrivacy } = V3;
    await openEditor({ snmpCommunities: [], snmpCredentials: { ...noPrivacy, ...privacy } });
    type('Port', '1161');
    expect(await save()).toEqual({ snmpCredentials: { ...noPrivacy, port: 1161 } });
  });

  it('a protocol chosen without a passphrase is not stored', async () => {
    const { privacyProtocol: _p, privacyPassphrase: _s, ...noPrivacy } = V3;
    await openEditor({ snmpCommunities: [], snmpCredentials: noPrivacy });
    type('Privacy protocol', 'des');
    type('Profile name', 'Renamed');
    expect(await save()).toEqual({ name: 'Renamed' });
  });
});

describe('Discovery profile: two people', () => {
  const sentAt = () => sent[0]!.updatedAt;

  it.each([
    ['the communities', () => { press('discovery-profile-community-replace'); type(COMMUNITY, 'typed'); }],
    ['the login', () => type('Port', '1161')],
  ])('an edit of %s says which state of the profile was read', async (_name, edit) => {
    await openEditor();
    edit();
    await save();
    expect(sentAt()).toBe(READ_AT);
  });

  it('another edit does not', async () => {
    await openEditor();
    type('Profile name', 'Renamed');
    await save();
    expect(sent[0]).toEqual({ name: 'Renamed' });
  });

  const refused = () => json({ error: 'This profile changed.', code: 'PROFILE_CHANGED' }, 409);

  it('a refused save reads the profile again, shows it and says so', async () => {
    await openEditor();
    press('discovery-profile-community-replace');
    type(COMMUNITY, 'typed');
    detail = { ...detail, name: 'Changed by a colleague', snmpCommunities: [MASK], updatedAt: '2026-12-02T08:00:00.000Z' };
    answerSave = refused;
    pressSave();
    expect(await screen.findByText(/Someone else changed this profile/)).toBeInTheDocument();
    // The form takes the values of the profile it was given in an effect after it is drawn.
    await waitFor(() => expect(screen.getByLabelText('Profile name')).toHaveValue('Changed by a colleague'));
    expect(screen.getByTestId('discovery-profile-community-stored')).toHaveTextContent('1');
    expect(vi.mocked(showToast)).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));

    // The next save goes by the state that is shown now.
    answerSave = () => json(detail);
    type('Port', '1161');
    pressSave();
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ snmpCredentials: { version: 'v2c', port: 1161 }, updatedAt: '2026-12-02T08:00:00.000Z' });
  });

  it('says that the profile could not be read again, and leaves the form', async () => {
    await openEditor();
    type('Port', '1161');
    answerSave = refused;
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) =>
      String(url) === '/discovery/profiles/profile-1' && !init?.method ? json({ error: 'no' }, 500) : answer(url, init));
    pressSave();
    expect(await screen.findByText(/could not be read again/)).toBeInTheDocument();
    expect(screen.getByLabelText('Port')).toHaveValue(1161);
  });
});
