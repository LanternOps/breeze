// The names and the sentence on a device's page that lead to an organization or
// a site, for a person who may open those records and for one who may not.
import '@/lib/i18n';

import { act, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceDetailPage from './DeviceDetailPage';
import DeviceAnomaliesPanel from './DeviceAnomaliesPanel';
import StartChatDialog from './startChat/StartChatDialog';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../hooks/useEventStream', () => ({ useEventStream: () => ({ subscribe: vi.fn() }) }));
vi.mock('../remote/ActiveSessionsBanner', () => ({ default: () => null }));
vi.mock('./DeviceOverviewState', () => ({ default: () => null }));

const ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const ONLY_OTHERS = 'Only somebody who may change the organization settings can turn it on.';

/** A grant without an action is one to read. */
const signIn = (scope: 'partner' | 'organization' | null, ...grants: string[]) =>
  useAuthStore.setState({
    tokens: scope === null ? null : { accessToken: `x.${btoa(JSON.stringify({ scope }))}.x`, expiresInSeconds: 900 },
    user: {
      id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true,
      permissions: scope === null ? undefined : grants.map((grant) => {
        const [resource, action = 'read'] = grant.split(':');
        return { resource, action };
      }),
    },
  } as never);

/** Who is asked about: whether they may open an organization, and a site. */
const PEOPLE = [
  ['a partner\'s person who may read them', () => signIn('partner', 'devices', 'organizations', 'sites'), true, true],
  ['a person of one organization', () => signIn('organization', 'devices', 'organizations', 'sites'), false, true],
  ['a partner\'s person who may read devices only', () => signIn('partner', 'devices'), false, false],
] as const;

beforeEach(() => {
  history.replaceState(null, '', `/devices/${ID}`);
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false } as never);
  vi.mocked(fetchWithAuth).mockImplementation(async (input) => {
    const url = String(input);
    if (url === `/devices/${ID}`) {
      return Response.json({ id: ID, hostname: 'edge-01', osType: 'windows', status: 'online', orgId: 'org-1', orgName: 'Example', siteId: 'site-1', siteName: 'HQ' });
    }
    if (url === '/config/ml-feature-flags') {
      return Response.json({ mlFeatureFlags: { 'ml.anomalies.enabled': { flag: 'ml.anomalies.enabled', enabled: false, defaultEnabled: false, source: 'org_settings' } } });
    }
    return Response.json({}, { status: 404 });
  });
});

describe.each(PEOPLE)('%s', (_who, signInAs, org, site) => {
  beforeEach(() => signInAs());

  it('finds the names on the device page as links only where the record opens', async () => {
    render(<DeviceDetailPage deviceId={ID} />);
    const location = await screen.findByTestId('device-header-location');
    expect(within(location).queryByRole('link', { name: 'Example' }) !== null).toBe(org);
    expect(within(location).queryByRole('link', { name: 'HQ' }) !== null).toBe(site);
    expect(location).toHaveTextContent(/Example.*HQ/);
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getByText('Example')).toBeInTheDocument();
    expect(crumbs.queryByRole('link', { name: 'Example' }) !== null).toBe(org);
  });

  it('gets a Devices crumb that opens, when working in another organization', async () => {
    useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false } as never);
    render(<DeviceDetailPage deviceId={ID} />);
    expect(await screen.findByRole('link', { name: 'Devices' })).toHaveAttribute('href', org ? '/organizations/org-1#devices' : '/devices');
  });

  it('finds the names in Start chat as links only where the record opens', async () => {
    render(<StartChatDialog open onClose={vi.fn()} device={{
      id: 'd1', name: 'Front desk', hostname: 'edge-01', status: 'online', orgId: 'org-1', orgName: 'Example', siteId: 'site-1', siteName: 'HQ',
    }} />);
    const dialog = within(screen.getByTestId('start-chat-dialog'));
    for (const [name, opens] of [['Example', org], ['HQ', site], ['Front desk', true]] as const) {
      expect(dialog.getByText(name)).toBeInTheDocument();
      expect(dialog.queryByRole('link', { name }) !== null, name).toBe(opens);
    }
    await screen.findByRole('alert');
  });

  // All of them read only: also who may open the settings finds them locked there.
  it('is told who can turn anomaly detection on, without being sent there', async () => {
    render(<DeviceAnomaliesPanel deviceId="d1" />);
    expect(await screen.findByText(ONLY_OTHERS)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });
});

it.each([
  ['a partner\'s person', 'partner', true],
  ['a person of one organization, for whom the settings do not open', 'organization', false],
] as const)('%s who may change organizations is sent to the settings only if they open', async (_who, scope, opens) => {
  signIn(scope, 'devices', 'organizations', 'organizations:write');
  render(<DeviceAnomaliesPanel deviceId="d1" />);
  await screen.findByText('Anomaly detection disabled');
  const link = screen.queryByRole('link', { name: 'organization settings' });
  if (opens) expect(link).toHaveAttribute('href', '/settings/organizations/org-1#ai');
  else expect(link).toBeNull();
  expect(screen.queryByText(ONLY_OTHERS) !== null).toBe(!opens);
});

it('a person who may not read devices finds the device in Start chat as text', () => {
  signIn('partner', 'tickets');
  render(<StartChatDialog open onClose={vi.fn()} device={{
    id: 'd1', name: 'Front desk', hostname: 'edge-01', status: 'online', orgId: 'org-1', orgName: 'Example', siteId: null, siteName: null,
  }} />);
  expect(screen.getByText('Front desk')).toBeInTheDocument();
  expect(screen.queryByRole('link')).toBeNull();
});

it('neither the link nor the sentence of the anomalies stands there before the session is known', async () => {
  signIn(null);
  render(<DeviceAnomaliesPanel deviceId="d1" />);
  await screen.findByText('Anomaly detection disabled');
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByText(/organization settings/)).toBeNull();
  act(() => signIn('partner', 'devices', 'organizations', 'organizations:write'));
  expect(screen.getByRole('link', { name: 'organization settings' })).toBeInTheDocument();
});
