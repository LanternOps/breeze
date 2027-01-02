/**
 * Who is offered what on the page of a network asset. Each control asks for the
 * permission of its route: the asset and its SNMP settings devices:write, its web
 * page devices:execute with remote:access, a network check alerts:write, the map
 * topology:read. Everybody else reads the same values.
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../topology/TopologyEntry', () => ({ default: () => <div data-testid="stub-map" /> }));
vi.mock('./PhysicalPlacementCard', () => ({ default: () => null }));
vi.mock('./AssetCircuitCard', () => ({ default: () => null }));
vi.mock('./networkDevice/MetricHistoryCharts', () => ({ MetricHistoryCharts: () => null }));

import NetworkDeviceDetailPage from './NetworkDeviceDetailPage';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

const ID = '11111111-1111-1111-1111-111111111111';
const ASSET = {
  id: ID, orgId: 'org-1', siteId: 'site-1', siteName: 'HQ', assetType: 'switch', typeSource: 'manual', detectedAssetType: 'router',
  approvalStatus: 'approved', isOnline: true, hostname: 'core-switch-01', label: 'Main Switch', ipAddress: '10.0.0.2',
  openPorts: [{ port: 22, service: 'ssh' }, { port: 23, service: 'telnet' }, { port: 80, service: 'http' }], snmpData: {},
  webPages: { state: 'found', pages: [{ port: 80, scheme: 'http', confirmed: true }] },
  linkedDeviceId: 'dev-9', linkedDeviceName: 'pc-9', linkSource: 'manual', discoveryMethods: [], tags: ['core'], notes: 'Closet A',
  snmpMonitoringEnabled: true, lastSeenAt: new Date().toISOString(),
};
const SNMP = {
  id: 's-1', snmpVersion: 'v2c', port: 1161, community: '********', username: null, templateId: 't-1',
  pollingInterval: 600, isActive: true, lastPolled: null, lastStatus: 'online',
};
type Given = { asset?: Record<string, unknown>; snmp?: Record<string, unknown> | null; collection?: unknown };

const signIn = (permissions: readonly string[] | undefined) => useAuthStore.setState({
  user: { id: 'u1', permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
});
async function open(hash = '', { asset = {}, snmp = SNMP, collection = null }: Given = {}) {
  window.history.replaceState(null, '', `/devices/network/${ID}${hash}`);
  fetchMock.mockImplementation(async (url: string) => {
    if (url === `/discovery/assets/${ID}`) return json({ data: { ...ASSET, ...asset } });
    if (url === `/monitoring/assets/${ID}`) return json({ enabled: snmp !== null, snmpDevice: snmp, collection });
    if (url === '/snmp/templates') return json({ data: [{ id: 't-1', name: 'Switch template' }] });
    if (url.startsWith('/monitoring/templates/suggest')) {
      return json({ suggestion: { templateId: 't-2', templateName: 'Better template', reason: 'sysObjectID', confidence: 'exact' } });
    }
    return json({ data: [] });
  });
  const view = render(<NetworkDeviceDetailPage assetId={ID} />);
  await screen.findByTestId('network-device-name');
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return view;
}
const shown = (ids: readonly string[]) => ids.filter((id) => screen.queryByTestId(id) !== null);

const READER = ['devices:read', 'topology:read'];
const WRITER = [...READER, 'devices:write'];
const OPENS_WEB_PAGES = [...READER, 'devices:execute', 'remote:access'];
const LINE = 'You can view these settings. Changing them needs the permission to edit devices.';

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom measures every width as 0, and the tab strip would fold its tabs away.
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(2000);
});

const WRITES = [
  'network-detail-card-check-now', 'network-detail-edit-identity', 'network-detail-edit-link', 'network-detail-setup-monitoring',
];
const WEB = ['network-detail-open-web-ui', 'network-detail-other-port', 'network-detail-port-proxy-80'];

describe('the overview', () => {
  const noHealth: Given = { asset: { snmpMonitoringEnabled: false }, snmp: null };
  it.each([
    ['a reader', READER, []],
    ['devices:write', WRITER, WRITES],
    ['devices:execute and remote:access', OPENS_WEB_PAGES, WEB],
    ['devices:execute without remote:access', [...READER, 'devices:execute'], []],
    ['remote:access without devices:execute', [...READER, 'remote:access'], []],
    ['every permission', ['*:*'], [...WRITES, ...WEB]],
    ['permissions not loaded yet', undefined, []],
  ])('%s', async (_who, permissions, offered) => {
    signIn(permissions);
    await open('', noHealth);
    expect(shown([...WRITES, ...WEB])).toEqual(offered);
    // The values are there to read, and so is the way to the settings.
    expect(screen.getByTestId('network-detail-ports-count')).toHaveTextContent('3');
    expect(screen.getByTestId('network-detail-settings')).toBeInTheDocument();
    expect(screen.queryByText(/permission/i)).toBeNull();
  });

  it.each([['', 'network-detail-suppressed'], ['#overview/settings/link', 'network-settings-link-suppressed']])('an unlinked asset (%s): "Link it manually" only for a person who may', async (hash, line) => {
    const given = { asset: { linkedDeviceId: null, autoLinkSuppressedAt: '2026-09-01T00:00:00.000Z' } };
    signIn(READER);
    const view = await open(hash, given);
    expect(await screen.findByTestId(line)).toHaveTextContent(/because someone unlinked it\.$/);
    view.unmount();
    signIn(WRITER);
    await open(hash, given);
    expect(await screen.findByTestId(line)).toHaveTextContent(/Link it manually to turn it back on\.$/);
  });

  it('says what a port is where the button for its web page would be', async () => {
    signIn(READER);
    await open('', { asset: { openPorts: [{ port: 902, service: 'esxi' }], webPages: { state: 'found', pages: [{ port: 902, scheme: 'https', confirmed: true }] } } });
    expect(screen.getByTestId('network-detail-port-number').parentElement).toHaveTextContent(/management/i);
  });

  it.each(['switch', 'printer'])('a %s without a template: the choice of one only for a person who may save it', async (assetType) => {
    const given = { asset: { assetType }, collection: { status: 'no_template', templateId: null, pollingInterval: 300, lastPolledAt: null, consecutiveFailures: 0, oids: [] } };
    signIn(READER);
    const view = await open('', given);
    expect(await screen.findByTestId('network-detail-health-no-template')).toBeInTheDocument();
    expect(screen.queryByTestId('network-detail-health-pick-template')).toBeNull();
    view.unmount();
    signIn(WRITER);
    await open('', given);
    expect(await screen.findByTestId('network-detail-health-pick-template')).toBeInTheDocument();
  });

  it('a check that somebody else started is still told to a reader', async () => {
    signIn(READER);
    await open('', { asset: { probe: { state: 'pending', observedAt: null, responseMs: null } } });
    expect(screen.getByTestId('network-detail-card-probe-status')).toBeInTheDocument();
    expect(screen.queryByTestId('network-detail-card-check-now')).toBeNull();
  });
});

it('the Monitoring tab offers Edit only to a person who may save', async () => {
  signIn(READER);
  const view = await open('#monitoring');
  expect(screen.getByTestId('network-detail-poll-transport')).toHaveTextContent('v2c · 1161');
  expect(screen.queryByTestId('network-detail-edit-poll-config')).toBeNull();
  view.unmount();
  signIn(WRITER);
  await open('#monitoring');
  expect(screen.getByTestId('network-detail-edit-poll-config')).toBeInTheDocument();
});

describe('the settings', () => {
  /** What changes something in each section. The checks need alerts:write, as the page that makes one. */
  const SECTIONS: Array<[section: string, controls: string[]]> = [
    ['identity', ['network-settings-identity-type-reset', 'network-settings-identity-change-site', 'network-settings-identity-cancel', 'network-settings-identity-save']],
    ['monitoring', ['network-settings-snmp-suggestion-apply', 'network-settings-snmp-pause', 'network-settings-monitoring-cancel', 'network-settings-monitoring-save']],
    ['link', ['network-settings-link-unlink']],
    ['danger', ['network-settings-dismiss', 'network-settings-delete']],
  ];
  const fields = () => [...screen.getByTestId('network-asset-settings-modal').querySelectorAll<HTMLInputElement>('input, select, textarea')];

  it.each(SECTIONS)('%s: a reader reads it, with one line that names the permission', async (section, controls) => {
    signIn(READER);
    await open(`#overview/settings/${section}`);
    await screen.findByTestId(`network-settings-panel-${section}`);
    expect(screen.getAllByText(LINE)).toHaveLength(1);
    expect(shown(controls)).toEqual([]);
    for (const field of fields()) expect(field).toBeDisabled();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET')).toEqual([]);
  });

  it.each(SECTIONS)('%s: a person with devices:write changes it, and is told nothing', async (section, controls) => {
    signIn(WRITER);
    await open(`#overview/settings/${section}`);
    await screen.findByTestId(`network-settings-panel-${section}`);
    expect(screen.queryByText(LINE)).toBeNull();
    expect(shown(controls)).toEqual(controls);
    for (const field of fields()) expect(field).toBeEnabled();
  });

  it.each(SECTIONS)('%s: while the permissions are on their way neither the line nor a button flashes', async (section, controls) => {
    signIn(undefined);
    await open(`#overview/settings/${section}`);
    await screen.findByTestId(`network-settings-panel-${section}`);
    expect(screen.queryByText(LINE)).toBeNull();
    expect(shown(controls)).toEqual([]);
    act(() => signIn(WRITER));
    await waitFor(() => expect(shown(controls)).toEqual(controls));
  });

  it('a reader sees the stored values, and of a secret only that there is one', async () => {
    signIn(READER);
    await open('#overview/settings/monitoring');
    expect(await screen.findByTestId('network-settings-snmp-port')).toHaveValue(1161);
    expect(screen.getByTestId('network-settings-snmp-interval')).toHaveValue(600);
    expect(screen.getByTestId('network-settings-snmp-community-stored')).toHaveTextContent(/^Stored$/);
    expect(screen.queryByTestId('network-settings-snmp-suggestion')).toBeNull();
  });

  it('without SNMP a reader sees that, not the values a new setup would start with', async () => {
    signIn(READER);
    await open('#overview/settings/monitoring', { snmp: null });
    expect(await screen.findByTestId('network-settings-monitoring-unset')).toHaveTextContent('SNMP · Not configured');
    expect(screen.queryByTestId('network-settings-snmp-version')).toBeNull();
  });

  it('without SNMP no form of a new setup stands there while the permissions are on their way', async () => {
    signIn(undefined);
    await open('#overview/settings/monitoring', { snmp: null });
    expect(screen.queryByTestId('network-settings-snmp-version')).toBeNull();
    expect(screen.queryByTestId('network-settings-monitoring-unset')).toBeNull();
    act(() => signIn(WRITER));
    expect(screen.getByTestId('network-settings-snmp-version')).toBeEnabled();
  });

  it.each([
    ['identity', 'network-settings-identity-name', 'Main Switch'],
    ['monitoring', 'network-settings-snmp-port', 1161],
  ])('%s: what was typed before the fields were locked does not stand there as a stored value', async (section, field, stored) => {
    signIn(undefined);
    await open(`#overview/settings/${section}`);
    fireEvent.change(screen.getByTestId(field), { target: { value: '99' } });
    act(() => signIn(READER));
    expect(screen.getByTestId(field)).toBeDisabled();
    expect(screen.getByTestId(field)).toHaveValue(stored);
  });

  it('an asset without a link: only a person who may change it is offered one', async () => {
    const unlinked = { asset: { linkedDeviceId: null, linkedDeviceName: null } };
    signIn(READER);
    const view = await open('#overview/settings/link', unlinked);
    expect(screen.getByTestId('network-settings-panel-link')).toHaveTextContent('Not linked to a managed device yet.');
    expect(screen.queryByTestId('network-detail-link-manually')).toBeNull();
    view.unmount();
    signIn(WRITER);
    await open('#overview/settings/link', unlinked);
    expect(screen.getByTestId('network-detail-link-manually')).toBeInTheDocument();
  });

  it.each([[READER, false], [WRITER, false], [[...READER, 'alerts:write'], true]])('with %j "Add check" is offered: %s', async (permissions, offered) => {
    signIn(permissions);
    await open('#overview/settings/monitoring');
    await screen.findByTestId('network-settings-monitoring-status');
    expect(screen.queryByTestId('network-settings-check-add') !== null).toBe(offered);
  });
});

describe('the Topology tab, which reads with topology:read', () => {
  const tab = () => screen.queryByTestId('network-detail-tab-topology');

  it('is listed and opens for a person who has it', async () => {
    signIn(READER);
    await open('#topology');
    expect(tab()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('stub-map')).toBeInTheDocument();
  });

  it('is not listed without it, and its address shows the overview, from which the settings open', async () => {
    signIn(['devices:read']);
    await open('#topology');
    expect(tab()).toBeNull();
    expect(screen.queryByTestId('stub-map')).toBeNull();
    expect(screen.getByTestId('network-detail-overview')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('network-detail-settings'));
    expect(window.location.hash).toBe('#overview/settings/identity');
    expect(screen.getByTestId('network-settings-panel-identity')).toBeInTheDocument();
  });

  it('comes with the permissions, and its address opens it then', async () => {
    signIn(undefined);
    await open('#topology');
    expect(tab()).toBeNull();
    act(() => signIn(READER));
    expect(screen.getByTestId('stub-map')).toBeInTheDocument();
    expect(window.location.hash).toBe('#topology');
  });
});
