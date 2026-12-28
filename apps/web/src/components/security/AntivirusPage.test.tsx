import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { ANTIVIRUS_TILES } from './antivirusDeviceList';
import { antivirusFilterFields } from './antivirusDeviceList';
import { COUNTS_URL, countsAnswer, countsCalls, notReportedFixture, securityStatusFixture } from './securityTestFixtures';
import { i18n } from '@/lib/i18n';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'antivirus-list';
const ORG_A = 'org-a';

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });

const ROWS = () => [
  device(1, { status: 'protected', antivirusStatus: 'protected', realTimeProtection: true }),
  device(2, { status: 'at_risk', antivirusStatus: 'unprotected', realTimeProtection: false }),
  device(3, {
    status: 'unprotected',
    antivirusStatus: 'unknown',
    realTimeProtection: null,
    provider: { id: 'unknown', name: 'ServerFallbackName', vendor: 'Unknown' },
  }),
];

// 12 devices: 6 protected, 2 unprotected, 1 unknown, 3 not reported (#14548: antivirus only).
const TILES = { total: 12, protected: 6, unprotected: 2, unknown: 1, notReported: 3 };
const PROVIDERS = { 'provider:windows_defender': 7, 'provider:sophos': 2 };

type Answer = (url: string, body: unknown) => Response | Promise<Response> | undefined;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; other?: Answer; counts?: Record<string, number> } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, (url, body) =>
    opts.other?.(url, body) ?? countsAnswer(opts.counts ?? { ...TILES, ...PROVIDERS })(url, body) ?? json({ data: [] }));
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
      sort: { key: 'securityStatus.antivirusStatus', dir: 'asc' },
    });
    // The tiles and the chart are counts over the list's own query: no dashboard read (#13852).
    expect(server.calls.map((c) => c.url).filter((u) => u.startsWith('/security/'))).toEqual([]);
  });

  it('draws the provider, status and real-time columns, each sorting on the server', async () => {
    const server = serve();
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).getByTestId(`antivirus-provider-${uuid(1)}`)).toHaveTextContent('Microsoft Defender');
    expect(within(t).getByTestId(`antivirus-status-${uuid(1)}`)).toHaveTextContent('Protected');
    expect(within(t).getByTestId(`antivirus-status-${uuid(2)}`)).toHaveTextContent('Unprotected');
    expect(within(t).getByTestId(`antivirus-realtime-${uuid(1)}`)).toHaveTextContent('Active');
    expect(within(t).getByTestId(`antivirus-realtime-${uuid(2)}`)).toHaveTextContent('Inactive');

    for (const [name, key] of [
      ['Provider', 'securityStatus.provider'],
      ['Real-time', 'securityStatus.realTimeProtection'],
      ['Status', 'securityStatus.antivirusStatus'],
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
    serve({ counts: { ...TILES, 'provider:unknown': 1 } });
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).getByTestId(`antivirus-provider-${uuid(3)}`)).toHaveTextContent(/^Unknown$/);
    expect(await screen.findByTestId('antivirus-provider-count-unknown')).toHaveTextContent(/^Unknown1$/);
    expect(screen.queryByText('ServerFallbackName')).toBeNull();
  });

  it.each([
    ['Protected', { field: 'securityStatus.antivirusStatus', operator: 'equals', value: 'protected' }],
    ['Unprotected', { field: 'securityStatus.antivirusStatus', operator: 'equals', value: 'unprotected' }],
    ['Unknown', { field: 'securityStatus.antivirusStatus', operator: 'equals', value: 'unknown' }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
    ['Not reported', { field: 'securityStatus.reported', operator: 'equals', value: false }],
  ])('the %s quick filter asks the server for the matching devices', async (label, condition) => {
    const server = serve();
    render(<AntivirusPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  it('a device with no security report is blank in every column, never Unprotected or a provider (#13852)', async () => {
    serve({ rows: [summary(7, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture() } })] });
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).getByTestId(`antivirus-provider-${uuid(7)}`)).toHaveTextContent(/^-$/);
    expect(within(t).getByTestId(`antivirus-status-${uuid(7)}`)).toHaveTextContent(/^-$/);
    expect(within(t).getByTestId(`antivirus-realtime-${uuid(7)}`)).toHaveTextContent(/^-$/);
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

  // The list takes the page's full width, with the provider breakdown above it
  // as a compact block: beside it the list's toolbar was squeezed (#14388).
  it('puts the provider breakdown above the list, which takes the full width', async () => {
    serve();
    render(<AntivirusPage />);
    const breakdown = await screen.findByTestId('antivirus-provider-breakdown');
    const list = await screen.findByTestId(`${LIST}-table`);
    // Before the list in the page, and not a column beside it.
    expect(breakdown.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(breakdown.contains(list)).toBe(false);
    for (let el: HTMLElement | null = list; el && el.dataset.testid !== 'antivirus-page'; el = el.parentElement) {
      expect(el.getAttribute('class') ?? '', el.dataset.testid ?? el.tagName).not.toMatch(/(^|\s)(lg|md|xl):col-span-|(^|\s)(lg|md|xl):grid-cols-/);
    }
    // Compact: the chart is a small fixed square, not a tall column.
    expect(screen.getByTestId('antivirus-provider-chart').getAttribute('class')).toMatch(/\bh-28\b/);
  });
});

// #14548: the Status column is the antivirus status, and an offline or updating
// device keeps it, with a separate marker beside it.
describe('AntivirusPage offline and updating marker (#14548)', () => {
  it.each([['offline', 'Offline'], ['updating', 'Updating']])('a %s device keeps its antivirus status and shows a %s marker', async (state, label) => {
    serve({ rows: [device(1, { status: 'offline', antivirusStatus: 'protected', realTimeProtection: true }, { status: state } as never)] });
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).getByTestId(`antivirus-status-${uuid(1)}`)).toHaveTextContent(/^Protected$/);
    expect(within(t).getByTestId(`antivirus-device-state-${uuid(1)}`)).toHaveTextContent(label);
  });

  it('an online device has no marker, and an unreported device none either', async () => {
    serve({ rows: [device(1, { antivirusStatus: 'protected' }, { status: 'online' }), summary(7, { orgId: ORG_A, orgName: 'Alpha Org', status: 'offline', projections: { securityStatus: notReportedFixture() } })] });
    render(<AntivirusPage />);
    const t = await table();
    expect(within(t).queryByTestId(`antivirus-device-state-${uuid(1)}`)).toBeNull();
    expect(within(t).queryByTestId(`antivirus-device-state-${uuid(7)}`)).toBeNull();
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
      'securityStatus.provider', 'securityStatus.antivirusStatus', 'securityStatus.realTimeProtection', 'securityStatus.reported',
    ]);
    expect(fields[1]!.enumValues).toEqual(['protected', 'unknown', 'unprotected']);
  });
});

// #13852: the tiles count the list's own status, each the list's total under
// the matching quick filter; a device with no report is "Not reported" only.
describe('AntivirusPage summary tiles (#13852)', () => {
  it('reads the tiles as one counts request over the list\'s own query, each the condition of its quick filter', async () => {
    const server = serve();
    render(<AntivirusPage />);
    await table();
    await waitFor(async () => expect(await tile('total')).toBe('12'));
    expect(await tile('protected')).toBe('6');
    expect(await tile('unprotected')).toBe('2');
    expect(await tile('unknown')).toBe('1');
    expect(await tile('not-reported')).toBe('3');
    // Coverage is protected of the devices that report: 6 of 9 → 67%.
    expect(await tile('coverage')).toBe('67%');
    expect(screen.queryByTestId('antivirus-stat-offline')).toBeNull();
    expect(screen.queryByTestId('antivirus-stat-at-risk')).toBeNull();
    const tilesRequest = countsCalls(server).find((c) => c.counts.some((count) => count.key === 'protected'))!;
    expect(tilesRequest.query).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
    expect(tilesRequest.query.filter).toBeUndefined();
    expect(tilesRequest.counts.map((c) => c.key)).toEqual(['total', 'protected', 'unprotected', 'unknown', 'notReported']);
    for (const [key, label] of [['protected', 'Protected'], ['unprotected', 'Unprotected'], ['unknown', 'Unknown'], ['notReported', 'Not reported']]) {
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
      const chip = tilesRequest.counts.find((c) => c.key === key)!.filter;
      await waitFor(() => expect(lastQuery(server).filter).toEqual(chip));
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
      await waitFor(() => expect(lastQuery(server).filter).toBeUndefined());
    }
  });

  it('counts each provider over the list\'s devices, in requests of at most 8, one after another', async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let providerRequestsSeen = 0;
    const server = serve({
      other: (url, body) => {
        if (url !== COUNTS_URL || !(body as { counts: Array<{ key: string }> }).counts[0]!.key.startsWith('provider')) return undefined;
        providerRequestsSeen += 1;
        if (providerRequestsSeen > 1) return undefined;
        // Hold the first provider request: the next one must wait for it.
        return held.then(() => countsAnswer(PROVIDERS)(url, body)!);
      },
    });
    render(<AntivirusPage />);
    await waitFor(() => expect(providerRequestsSeen).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(providerRequestsSeen).toBe(1);
    await act(async () => release());
    expect(await screen.findByTestId('antivirus-provider-count-windows_defender')).toHaveTextContent(/^Microsoft Defender7$/);
    expect(screen.getByTestId('antivirus-provider-count-sophos')).toHaveTextContent('2');
    // A provider with no device is not drawn.
    expect(screen.queryByTestId('antivirus-provider-count-eset')).toBeNull();
    const providerRequests = countsCalls(server).filter((c) => c.counts[0]!.key.startsWith('provider'));
    expect(providerRequests.length).toBe(Math.ceil(ANTIVIRUS_PROVIDERS.length / 8));
    for (const request of providerRequests) expect(request.counts.length).toBeLessThanOrEqual(8);
    expect(providerRequests.flatMap((r) => r.counts.map((c) => c.filter!.conditions[0]!.value)))
      .toEqual(ANTIVIRUS_PROVIDERS.map((p) => p.id));
  });

  it('each tile opens the devices it counts, in the list below', async () => {
    const server = serve();
    render(<AntivirusPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('antivirus-stat-total')).toHaveTextContent('12'));
    for (const [testId, key] of [
      ['antivirus-stat-protected', 'protected'], ['antivirus-stat-unprotected', 'unprotected'], ['antivirus-stat-unknown', 'unknown'],
      ['antivirus-stat-not-reported', 'notReported'], ['antivirus-stat-total', 'total'],
    ]) {
      const link = screen.getByTestId(testId).closest('a')!;
      fireEvent.click(link);
      const condition = ANTIVIRUS_TILES[key as keyof typeof ANTIVIRUS_TILES];
      await waitFor(() => expect(lastQuery(server).filter).toEqual(condition ? { operator: 'AND', conditions: [condition] } : undefined));
    }
  });

  it('a provider of the breakdown opens its devices in the list', async () => {
    const server = serve();
    render(<AntivirusPage />);
    await table();
    fireEvent.click(within(await screen.findByTestId('antivirus-provider-count-sophos')).getByRole('link', { name: 'Sophos' }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({
      operator: 'AND', conditions: [{ field: 'securityStatus.provider', operator: 'equals', value: 'sophos' }],
    }));
  });

  it('gives every provider a colour of its own', async () => {
    serve({ counts: { ...TILES, ...Object.fromEntries(ANTIVIRUS_PROVIDERS.map((p) => [`provider:${p.id}`, 1])) } });
    render(<AntivirusPage />);
    const colours = (await screen.findAllByTestId(/^antivirus-provider-count-/)).map((item) => item.querySelector('circle')?.getAttribute('fill') ?? null);
    expect(colours).toHaveLength(ANTIVIRUS_PROVIDERS.length);
    expect(colours).not.toContain(null);
    expect(new Set(colours).size).toBe(ANTIVIRUS_PROVIDERS.length);
  });

  it('shows 0% coverage, not NaN, when no device reports', async () => {
    serve({ counts: { total: 2, notReported: 2 } });
    render(<AntivirusPage />);
    await waitFor(async () => expect(await tile('coverage')).toBe('0%'));
    expect(await tile('total')).toBe('2');
    expect(await tile('not-reported')).toBe('2');
  });

  it('shows an em dash on every tile when the counts read fails, and the list stays up (#2472)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    serve({ other: (url) => (url === COUNTS_URL ? json({ error: 'x' }, 500) : undefined) });
    render(<AntivirusPage />);
    await table();
    await waitFor(async () => expect(await tile('total')).toBe('—'));
    for (const id of ['protected', 'unprotected', 'unknown', 'not-reported', 'coverage']) {
      expect(await tile(id)).toBe('—');
    }
    expect(screen.queryByText('Provider Distribution')).toBeNull();
  });

  it('switching organization asks for that organization\'s tiles and providers', async () => {
    const server = serve();
    render(<AntivirusPage />);
    await waitFor(async () => expect(await tile('total')).toBe('12'));
    act(() => useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never));
    await waitFor(() => {
      const scoped = countsCalls(server).filter((c) => c.query.scope.orgIds?.[0] === ORG_A);
      expect(scoped.some((c) => c.counts.some((count) => count.key === 'protected'))).toBe(true);
      expect(scoped.some((c) => c.counts[0]!.key.startsWith('provider'))).toBe(true);
    });
  });
});
