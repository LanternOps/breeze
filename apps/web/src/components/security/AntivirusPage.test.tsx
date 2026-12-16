import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListSecurityStatusProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The Antivirus page on the shared device list (#13868, W6b item 3).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import AntivirusPage from './AntivirusPage';
import { ANTIVIRUS_PROVIDERS } from './antivirusProviders';
import { antivirusFilterFields } from './antivirusDeviceList';
import { securityStatusFixture } from './securityTestFixtures';
import { i18n } from '@/lib/i18n';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'antivirus-list';
const ORG_A = 'org-a';

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });

const ROWS = () => [
  device(1, { status: 'protected', realTimeProtection: true }),
  device(2, { status: 'at_risk', realTimeProtection: false }),
  device(3, {
    status: 'unprotected',
    realTimeProtection: null,
    provider: { id: 'unknown', name: 'ServerFallbackName', vendor: 'Unknown' },
  }),
];

// Posture-risk counts that disagree with AV coverage: the tiles must not read them (#10378).
const dashboardWith = (antivirus: unknown, providers: unknown[] = [
  { providerId: 'windows_defender', providerName: 'Microsoft Defender', deviceCount: 35, coverage: 100 },
]) => ({
  data: {
    totalDevices: 39, protectedDevices: 0, atRiskDevices: 39, unprotectedDevices: 0, offlineDevices: 4,
    providers,
    ...(antivirus === undefined ? {} : { antivirus }),
  },
});

type Answer = (url: string, body: unknown) => Response | undefined;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; dashboard?: Response } = {}) {
  const rows = opts.rows ?? ROWS();
  const other: Answer = (url) => {
    if (url === '/security/dashboard') return opts.dashboard ?? json(dashboardWith({ protected: 35, unprotected: 0, unknown: 0 }));
    return undefined;
  };
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, (url, body) => other(url, body) ?? json({ data: [] }));
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];
// The tile's value line (the label sits in a sibling <p>).
const tile = async (id: string) => (await screen.findByTestId(`antivirus-stat-${id}`)).querySelector('p.text-xl')?.textContent;

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/security/antivirus');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('AntivirusPage on the shared device list', () => {
  it('reads the securityStatus projection, healthiest first', async () => {
    const server = serve();
    render(<AntivirusPage />);
    await table();
    expect(server.queries[0]).toMatchObject({
      scope: {},
      class: 'agent',
      include: [{ name: 'securityStatus', args: {} }],
      sort: { key: 'securityStatus.status', dir: 'asc' },
    });
    // Only the tiles and the chart come from the dashboard: no per-page status read.
    expect(server.calls.map((c) => c.url).filter((u) => u.startsWith('/security/'))).toEqual(['/security/dashboard']);
  });

  it('draws the provider, status and real-time columns, each sorting on the server', async () => {
    const server = serve();
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).getByTestId(`antivirus-provider-${uuid(1)}`)).toHaveTextContent('Microsoft Defender');
    expect(within(t).getByTestId(`antivirus-status-${uuid(1)}`)).toHaveTextContent('Protected');
    expect(within(t).getByTestId(`antivirus-status-${uuid(2)}`)).toHaveTextContent('At Risk');
    expect(within(t).getByTestId(`antivirus-realtime-${uuid(1)}`)).toHaveTextContent('Active');
    expect(within(t).getByTestId(`antivirus-realtime-${uuid(2)}`)).toHaveTextContent('Inactive');

    for (const [name, key] of [
      ['Provider', 'securityStatus.provider'],
      ['Real-time', 'securityStatus.realTimeProtection'],
      ['Status', 'securityStatus.status'],
    ]) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
  });

  it('leaves a real-time reading the device did not give blank (#8252: never Inactive)', async () => {
    serve();
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).getByTestId(`antivirus-realtime-${uuid(3)}`)).toHaveTextContent(/^-$/);
  });

  it('renders provider id "unknown" as the localized Unknown, in the table and the legend (#8538)', async () => {
    serve({
      dashboard: json(dashboardWith({ protected: 0, unprotected: 0, unknown: 1 }, [
        { providerId: 'unknown', providerName: 'ServerFallbackName', deviceCount: 1, coverage: 100 },
      ])),
    });
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).getByTestId(`antivirus-provider-${uuid(3)}`)).toHaveTextContent(/^Unknown$/);
    await screen.findByText('Provider Distribution');
    expect(screen.queryByText('ServerFallbackName')).toBeNull();
  });

  it.each([
    ['Protected', { field: 'securityStatus.status', operator: 'equals', value: 'protected' }],
    ['At Risk', { field: 'securityStatus.status', operator: 'equals', value: 'at_risk' }],
    ['Unprotected', { field: 'securityStatus.status', operator: 'equals', value: 'unprotected' }],
    ['Offline', { field: 'securityStatus.status', operator: 'equals', value: 'offline' }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
  ])('the %s quick filter asks the server for the matching devices', async (label, condition) => {
    const server = serve();
    render(<AntivirusPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  it('a list the user may not read is the access-denied state, with no tiles', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<AntivirusPage />);
    expect(await screen.findByTestId('security-antivirus-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('antivirus-stat-total')).toBeNull();
  });

  it('gives the Provider Distribution chart card min-w-0 so it does not spill past its grid track on mobile (#7155)', async () => {
    serve();
    render(<AntivirusPage />);
    const heading = await screen.findByText('Provider Distribution');
    expect(heading.closest('div')!.className).toContain('min-w-0');
  });
});

describe('AntivirusPage filter fields', () => {
  const t = i18n.getFixedT('en', 'security');

  it('offers a provider filter over every provider id the server takes, by name', () => {
    const provider = antivirusFilterFields(t).find((f) => f.key === 'securityStatus.provider');
    expect(provider).toMatchObject({ type: 'enum', operators: ['equals', 'notEquals', 'in', 'notIn'] });
    expect(provider!.enumValues).toEqual(ANTIVIRUS_PROVIDERS.map((p) => p.id));
    expect(provider!.enumLabels!.windows_defender).toBe('Microsoft Defender');
    expect(provider!.enumLabels!.unknown).toBe('Unknown');
  });

  it('offers the status and real-time fields', () => {
    const fields = antivirusFilterFields(t);
    expect(fields.map((f) => f.key)).toEqual([
      'securityStatus.provider', 'securityStatus.status', 'securityStatus.realTimeProtection',
    ]);
    expect(fields[1]!.enumValues).toEqual(['protected', 'offline', 'at_risk', 'unprotected']);
  });
});

// #10378: the tiles count real-time protection from the dashboard's `antivirus`
// block, not its posture-risk counts.
describe('AntivirusPage summary tiles (#10378)', () => {
  it('counts real-time protection, not posture risk', async () => {
    serve();
    render(<AntivirusPage />);
    await waitFor(async () => expect(await tile('total')).toBe('35'));
    expect(await tile('protected')).toBe('35');
    expect(await tile('unprotected')).toBe('0');
    expect(await tile('coverage')).toBe('100%');
  });

  it('keeps unknown readings in the total but not in coverage', async () => {
    serve({ dashboard: json(dashboardWith({ protected: 96, unprotected: 6, unknown: 5 })) });
    render(<AntivirusPage />);
    await waitFor(async () => expect(await tile('total')).toBe('107'));
    expect(await tile('protected')).toBe('96');
    expect(await tile('unprotected')).toBe('6');
    // 96 / 107 = 89.7% -> 90%
    expect(await tile('coverage')).toBe('90%');
  });

  it('shows 0% coverage, not NaN, for an empty antivirus block', async () => {
    serve({ dashboard: json(dashboardWith({ protected: 0, unprotected: 0, unknown: 0 })) });
    render(<AntivirusPage />);
    await waitFor(async () => expect(await tile('coverage')).toBe('0%'));
    expect(await tile('total')).toBe('0');
  });

  it('shows an em dash on every tile when the dashboard read fails, and the list stays up (#2472)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serve({ dashboard: json({ error: 'x' }, 500) });
    render(<AntivirusPage />);
    await table();
    for (const id of ['total', 'protected', 'unprotected', 'coverage']) {
      expect(await tile(id)).toBe('—');
    }
  });

  it('shows an em dash, not posture counts, when the antivirus block is missing', async () => {
    serve({ dashboard: json(dashboardWith(undefined)) });
    render(<AntivirusPage />);
    await table();
    for (const id of ['total', 'protected', 'unprotected', 'coverage']) {
      expect(await tile(id)).toBe('—');
    }
  });
});
