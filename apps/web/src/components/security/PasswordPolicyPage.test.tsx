import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_FACTS, type DeviceListSecurityStatusProjection, type DeviceSummary, type FilterCondition } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { forgetDeviceFacts } from '../devices/facts/useDeviceFacts';
import { decodeListFilter } from '../shared/list/listFilterCodec';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

// The Password policy page on the shared device list (#13868, W6b item 3).

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import PasswordPolicyPage, { PASSWORD_POLICY_TILES } from './PasswordPolicyPage';
import { i18n, loadLocale } from '@/lib/i18n';
import {
  COUNTS_URL, FACTS_URL, countsAnswer, countsCalls, factsNamed, factsNotFound, filterHash, listRequest, notReportedFixture, securityStatusFixture,
} from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'password-policy-list';
const ORG_A = 'org-a';
// 13 devices: 6 compliant, 2 not, 3 unknown, 2 not reported → 75% of the 8 that were measured.
const TILES = { total: 13, compliant: 6, nonCompliant: 2, unknown: 3, notReported: 2 };
// The endpoint is read for the common failures panel only.
const SUMMARY = {
  total: 8, compliant: 5, nonCompliant: 3, compliancePercent: 63,
  commonFailures: [{ rule: 'Minimum length', count: 3 }],
};

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });

const ROWS = () => [
  device(1, { passwordPolicyCompliant: true, localAccounts: 4, adminAccounts: 1 }),
  device(2, {
    passwordPolicyCompliant: false,
    localAccounts: 7,
    adminAccounts: 3,
    passwordPolicyChecks: [
      { rule: 'Minimum length', key: 'minLength', pass: false, result: 'fail', current: '6', required: '12' },
      { rule: 'Complexity', key: 'complexity', pass: true, result: 'pass' },
      { rule: 'Lockout', key: 'lockout', pass: false, result: 'unknown', current: 'Unknown', required: '1-5' },
    ],
  }),
];

type Answer = (url: string, body: unknown) => Response | undefined;

function serve(opts: { rows?: DeviceSummary[]; list?: Response; other?: Answer } = {}) {
  const rows = opts.rows ?? ROWS();
  return serveDeviceList(fetchMock, () => opts.list ?? { rows, total: rows.length }, (url, body) => {
    const own = opts.other?.(url, body);
    if (own) return own;
    if (url.startsWith('/security/password-policy')) return json({ data: [], summary: SUMMARY });
    return countsAnswer(TILES)(url, body) ?? json({ data: [] });
  });
}

const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];

beforeEach(() => {
  fetchMock.mockReset();
  window.history.replaceState(null, '', '/security/password-policy');
  window.localStorage.clear();
  useAuthStore.setState({
    user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] },
  } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('PasswordPolicyPage on the shared device list', () => {
  it('reads the securityStatus projection, one row per device', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await table();
    expect(server.queries[0]).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
  });

  it('draws the compliance and account columns, each sorting on the server', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    const t = await table();
    expect(within(t).getByTestId(`password-compliant-${uuid(1)}`)).toHaveTextContent('Compliant');
    expect(within(t).getByTestId(`password-compliant-${uuid(2)}`)).toHaveTextContent('Non-compliant');
    expect(within(t).getByTestId(`password-local-${uuid(2)}`)).toHaveTextContent('7');
    expect(within(t).getByTestId(`password-admin-${uuid(2)}`)).toHaveTextContent('3');

    for (const [name, key] of [
      ['Password policy', 'securityStatus.passwordPolicyCompliant'],
      ['Local accounts', 'securityStatus.localAccounts'],
      ['Admin accounts', 'securityStatus.adminAccounts'],
    ]) {
      const header = within(await table()).getByRole('columnheader', { name: new RegExp(`^${name}`) });
      fireEvent.click(within(header).getByRole('button'));
      await waitFor(() => expect(lastQuery(server).sort?.key).toBe(key));
    }
  });

  it.each([
    ['Compliant', { field: 'securityStatus.passwordPolicyCompliant', operator: 'equals', value: true }],
    ['Non-compliant', { field: 'securityStatus.passwordPolicyCompliant', operator: 'equals', value: false }],
    ['Unknown', { field: 'securityStatus.passwordPolicyCompliant', operator: 'isNull', value: '' }],
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['macOS', { field: 'osType', operator: 'equals', value: 'macos' }],
    ['Linux', { field: 'osType', operator: 'equals', value: 'linux' }],
    ['Not reported', { field: 'securityStatus.reported', operator: 'equals', value: false }],
  ])('the %s quick filter asks the server for the matching devices', async (label, condition) => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server).filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  it('reads the tiles as counts over the list\'s own query; common failures stay on the endpoint (#13852)', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('password-stat-total')).toHaveTextContent('13'));
    expect(screen.getByTestId('password-stat-compliant')).toHaveTextContent('6');
    expect(screen.getByTestId('password-stat-noncompliant')).toHaveTextContent('2');
    expect(screen.getByTestId('password-stat-unknown')).toHaveTextContent('Unknown3');
    expect(screen.getByTestId('password-stat-not-reported')).toHaveTextContent('2');
    // Compliance is over the devices that were measured: 6 of 8.
    expect(screen.getByTestId('password-stat-compliance')).toHaveTextContent('75%');
    expect(screen.getByTestId('password-common-failures')).toHaveTextContent('Minimum length');
    expect(server.calls.filter((c) => c.url.startsWith('/security/password-policy')).map((c) => c.url))
      .toEqual(['/security/password-policy?limit=1']);
    const [request, ...more] = countsCalls(server);
    expect(more).toEqual([]);
    expect(request!.query).toMatchObject({ scope: {}, class: 'agent', include: [{ name: 'securityStatus', args: {} }] });
    expect(request!.counts.map((c) => c.key)).toEqual(['total', 'compliant', 'nonCompliant', 'unknown', 'notReported']);
    for (const [key, label] of [['compliant', 'Compliant'], ['nonCompliant', 'Non-compliant'], ['unknown', 'Unknown'], ['notReported', 'Not reported']]) {
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
      const chip = request!.counts.find((c) => c.key === key)!.filter;
      await waitFor(() => expect(lastQuery(server).filter).toEqual(chip));
      fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
      await waitFor(() => expect(lastQuery(server).filter).toBeUndefined());
    }
  });

  it('the active Unknown chip has the name and the words of the filter', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: 'Unknown' }));
    await waitFor(() => expect(lastQuery(server).filter?.conditions).toHaveLength(1));
    expect(within(screen.getByTestId('active-filter-chips')).getByTestId('filter-chip-securityStatus.passwordPolicyCompliant'))
      .toHaveTextContent(/^Password policy is unknown$/);
  });

  it('a report with a setting nobody read and no failure is Unknown, never Non-compliant', async () => {
    serve({ rows: [device(9, { passwordPolicyCompliant: null })] });
    render(<PasswordPolicyPage />);
    expect(within(await table()).getByTestId(`password-compliant-${uuid(9)}`)).toHaveTextContent(/^Unknown$/);
  });

  it('no compliance percentage when no device was measured', async () => {
    serve({ other: (url, body) => countsAnswer({ total: 5, unknown: 3, notReported: 2 })(url, body) });
    render(<PasswordPolicyPage />);
    await waitFor(() => expect(screen.getByTestId('password-stat-total')).toHaveTextContent('5'));
    expect(screen.getByTestId('password-stat-compliance')).toHaveTextContent('—');
  });

  it('a device with no security report says so, not Non-compliant (#13852)', async () => {
    serve({ rows: [summary(7, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture() } })] });
    render(<PasswordPolicyPage />);
    const t = await table();
    expect(within(t).getByTestId(`password-compliant-${uuid(7)}`)).toHaveTextContent(/^Not reported$/);
  });

  it('failed tiles show dashes; the list stays up', async () => {
    serve({ other: (url) => (url === COUNTS_URL ? json({ error: 'x' }, 500) : undefined) });
    render(<PasswordPolicyPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('password-summary-error')).toBeInTheDocument());
    expect(screen.getByTestId('password-stat-compliance')).toHaveTextContent('—');
    expect(screen.getByTestId('password-stat-not-reported')).toHaveTextContent('—');
  });

  it('switching organization asks for that organization\'s tiles', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await waitFor(() => expect(screen.getByTestId('password-stat-total')).toHaveTextContent('13'));
    act(() => useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never));
    await waitFor(() => expect(countsCalls(server).at(-1)!.query.scope).toEqual({ orgIds: [ORG_A] }));
  });

  it('Details shows each check of the device', async () => {
    serve();
    render(<PasswordPolicyPage />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(2)}`)[0]!);
    const drawer = await screen.findByTestId('password-policy-details');
    expect(within(drawer).getByText('host-2')).toBeInTheDocument();
    expect(within(drawer).getAllByTestId(/^password-check-/).map((r) => r.textContent)).toEqual([
      'Minimum lengthFail612',
      'ComplexityPassNot reportedNot reported',
      // A setting the agent did not read is Unknown, not Fail.
      'LockoutUnknownUnknown1-5',
    ]);
  });

  it('writes the checks and the common failures in the user\'s language', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      const check = (rule: string, key: string, current: string, required: string) => ({ rule, key, pass: false, result: 'fail' as const, current, required });
      serve({
        rows: [device(2, { passwordPolicyCompliant: false, passwordPolicyChecks: [
          check('Minimum length (12+)', 'min_length', '8 chars', '12 chars'),
          check('Complexity required', 'complexity', 'Disabled', 'Enabled'),
          check('Maximum age (90 days)', 'max_age', 'Never expires', '90 days'),
          check('Account lockout (5 attempts)', 'lockout', '10 attempts', '1-5 attempts'),
          check('Password history (5)', 'history', '0', '5+'),
        ] })],
        other: (url) => (url.startsWith('/security/password-policy')
          ? json({ data: [], summary: { ...SUMMARY, commonFailures: [{ rule: 'Complexity required', count: 3 }, { rule: 'Password history (5)', count: 1 }] } })
          : undefined),
      });
      render(<PasswordPolicyPage />);
      await table();
      const failures = await screen.findByTestId('password-common-failures');
      expect(failures).toHaveTextContent('Komplexität erforderlich3 Geräte');
      expect(failures).toHaveTextContent('Kennwortverlauf (5)1 Gerät');
      fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(2)}`)[0]!);
      const drawer = await screen.findByTestId('password-policy-details');
      expect(within(drawer).getAllByTestId(/^password-check-/).map((row) => [...row.querySelectorAll('td')].map((cell) => cell.textContent).filter((_, c) => c !== 1))).toEqual([
        ['Mindestlänge (12+)', '8 Zeichen', '12 Zeichen'],
        ['Komplexität erforderlich', 'Aus', 'Ein'],
        ['Höchstalter (90 Tage)', 'Läuft nie ab', '90 Tage'],
        ['Kontosperrung (5 Versuche)', '10 Versuche', '1 bis 5 Versuche'],
        ['Kennwortverlauf (5)', '0', '5+'],
      ]);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  describe('the details in the address', () => {
    const open = () => fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(2)}`)[0]!);

    it('name the open device beside the list\'s own keys, and leave when it closes', async () => {
      window.history.replaceState(null, '', '/security/password-policy#q=host');
      serve();
      render(<PasswordPolicyPage />);
      await table();
      open();
      await screen.findByTestId('password-policy-details');
      expect(window.location.hash).toMatch(/^#q=host(&|$)/);
      expect(new URLSearchParams(window.location.hash.slice(1)).get('details')).toBe(uuid(2));
      fireEvent.click(within(screen.getByTestId('password-policy-details')).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(screen.queryByTestId('password-policy-details')).toBeNull());
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.hash).toMatch(/^#q=host/);
      expect(window.location.hash).not.toContain('details');
    });

    it('close with Back, and closing them takes their step with it: the next Back leaves the page', async () => {
      window.history.replaceState(null, '', '/before');
      window.history.pushState(null, '', '/security/password-policy');
      serve();
      render(<PasswordPolicyPage />);
      await table();
      const details = () => screen.queryByTestId('password-policy-details');

      open();
      await waitFor(() => expect(details()).not.toBeNull());
      act(() => window.history.back());
      await waitFor(() => expect(details()).toBeNull());
      expect(window.location.hash).not.toContain('details');

      open();
      await waitFor(() => expect(details()).not.toBeNull());
      fireEvent.click(within(details()!).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(details()).toBeNull();
      expect(window.location.pathname).toBe('/security/password-policy');
      act(() => window.history.back());
      await waitFor(() => expect(window.location.pathname).toBe('/before'));
    });

    it('step back once when they are closed twice', async () => {
      window.history.replaceState(null, '', '/before');
      window.history.pushState(null, '', '/security/password-policy');
      serve();
      render(<PasswordPolicyPage />);
      await table();
      open();
      const drawer = await screen.findByTestId('password-policy-details');
      const back = vi.spyOn(window.history, 'back');
      const close = within(drawer).getByRole('button', { name: /close/i });
      act(() => { close.click(); close.click(); });
      expect(back).toHaveBeenCalledTimes(1);
      back.mockRestore();
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.pathname).toBe('/security/password-policy');
      // And they open and close again.
      open();
      fireEvent.click(within(await screen.findByTestId('password-policy-details')).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.pathname).toBe('/security/password-policy');
    });

    it('stay on the page when details opened by a link are closed', async () => {
      window.history.replaceState(null, '', '/before');
      window.history.pushState(null, '', `/security/password-policy#details=${uuid(2)}`);
      serve();
      render(<PasswordPolicyPage />);
      const drawer = await screen.findByTestId('password-policy-details');
      fireEvent.click(within(drawer).getByRole('button', { name: /close/i }));
      await waitFor(() => expect(window.location.hash).not.toContain('details'));
      expect(window.location.pathname).toBe('/security/password-policy');
    });

    it('ignore an address that names no device', async () => {
      window.history.replaceState(null, '', '/security/password-policy#details=..%2F..%2Fusers');
      serve();
      render(<PasswordPolicyPage />);
      await table();
      expect(screen.queryByTestId('security-details-not-listed')).toBeNull();
    });

    it('open that device again from a copied link, its name leading to the device', async () => {
      window.history.replaceState(null, '', `/security/password-policy#details=${uuid(2)}`);
      serve();
      render(<PasswordPolicyPage />);
      const drawer = await screen.findByTestId('password-policy-details');
      expect(within(drawer).getByRole('link', { name: 'host-2' })).toHaveAttribute('href', `/devices/${uuid(2)}`);
    });

    it('say so when the list of the link does not hold the device', async () => {
      window.history.replaceState(null, '', `/security/password-policy#details=${uuid(99)}`);
      serve();
      render(<PasswordPolicyPage />);
      const drawer = await screen.findByTestId('security-details-not-listed');
      expect(drawer).toHaveTextContent('This device is not on the page of the list that this link opens.');
      expect(within(drawer).getByRole('link', { name: 'Open the device' })).toHaveAttribute('href', `/devices/${uuid(99)}`);
    });
  });

  it('each tile opens the devices it counts, in the list below', async () => {
    const server = serve();
    render(<PasswordPolicyPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('password-stat-total')).toHaveTextContent('13'));
    for (const [testId, key] of [
      ['password-stat-compliant', 'compliant'], ['password-stat-noncompliant', 'nonCompliant'], ['password-stat-unknown', 'unknown'],
      ['password-stat-not-reported', 'notReported'], ['password-stat-total', 'total'],
    ]) {
      const link = screen.getByTestId(testId).closest('a')!;
      fireEvent.click(link);
      const condition = PASSWORD_POLICY_TILES[key as keyof typeof PASSWORD_POLICY_TILES];
      await waitFor(() => expect(lastQuery(server).filter).toEqual(condition ? { operator: 'AND', conditions: [condition] } : undefined));
    }
  });

  it('a list the user may not read is the access-denied state, with no tiles', async () => {
    serve({ list: json({ error: 'Forbidden' }, 403) });
    render(<PasswordPolicyPage />);
    expect(await screen.findByTestId('security-password-policy-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('password-stat-total')).toBeNull();
  });
});

describe('PasswordPolicyPage: links, "Open in Devices" and older servers (#15690)', () => {
  beforeEach(() => forgetDeviceFacts());
  const open = async (hash: string, facts = factsNotFound) => {
    window.history.replaceState(null, '', `/security/password-policy${hash}`);
    const server = serve({ other: facts });
    render(<PasswordPolicyPage />);
    await table();
    return server;
  };
  const only = (...conditions: FilterCondition[]) => ({ filter: { operator: 'AND', conditions } });
  const LINKS: Array<[string, Record<string, unknown>]> = [
    ['', {}],
    ['#class=agent', {}],
    ...Object.values(PASSWORD_POLICY_TILES as Record<string, FilterCondition | null>).flatMap((tile): Array<[string, Record<string, unknown>]> => (tile ? [[filterHash(tile), only(tile)]] : [])),
    ...([
      { field: 'securityStatus.localAccounts', operator: 'greaterThan', value: 3 },
      { field: 'securityStatus.adminAccounts', operator: 'notEquals', value: 1 },
      { field: 'securityStatus.adminAccounts', operator: 'equals', value: 0 },
      { field: 'securityStatus.passwordPolicyCompliant', operator: 'notEquals', value: true },
    ] as FilterCondition[]).map((condition): [string, Record<string, unknown>] => [filterHash(condition), only(condition)]),
    ['#q=host&sort=securityStatus.localAccounts.desc', { search: 'host', sort: { key: 'securityStatus.localAccounts', dir: 'desc' } }],
    [`#details=${uuid(2)}`, {}],
  ];

  it.each([['an older server', factsNotFound], ['a server that names the facts', factsNamed]])('an old link gives the same request: %s', async (_name, facts) => {
    for (const [hash, request] of LINKS) {
      const server = await open(hash, facts);
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      // One request, and exactly this one: no other devices, order or data.
      expect(server.queries, hash).toEqual([listRequest(request)]);
      cleanup();
      forgetDeviceFacts();
    }
  }, 15_000);

  it('saved columns, order and sort survive', async () => {
    window.localStorage.setItem('breeze.list.u1.security.password-policy', JSON.stringify({
      v: 1, pageSize: 100, sort: { key: 'securityStatus.adminAccounts', dir: 'desc' },
      columns: ['adminAccounts', 'localAccounts', 'passwordPolicyCompliant', 'hostname'].map((id) => ({ id, visible: true })).concat({ id: 'os', visible: false }),
    }));
    const server = await open('');
    expect(server.queries).toEqual([listRequest({ pageSize: 100, sort: { key: 'securityStatus.adminAccounts', dir: 'desc' } })]);
    const headers = within(await table()).getAllByRole('columnheader').map((h) => h.textContent?.trim()).filter(Boolean);
    expect(headers.slice(0, -1)).toEqual(['Admin accounts', 'Local accounts', 'Password policy', 'Device']);
  });

  it('Open in Devices carries filters and show=security', async () => {
    const condition: FilterCondition = { field: 'securityStatus.adminAccounts', operator: 'greaterThan', value: 2 };
    await open(`${filterHash(condition)}&q=web`, factsNamed);
    const link = await screen.findByTestId(`${LIST}-open-in-devices`);
    const [path, hash] = link.getAttribute('href')!.split('#');
    const params = new URLSearchParams(hash);
    expect(path).toBe('/devices');
    expect([params.get('class'), params.get('show'), params.get('q')]).toEqual(['agent', 'security', 'web']);
    expect(decodeListFilter(params.get('filters')!)).toEqual({ operator: 'AND', conditions: [condition] });
  });

  it('without the answer the page still works: its columns, filters and tiles, and no link to a list that does not know them', async () => {
    const server = await open('');
    await waitFor(() => expect(server.calls.some((c) => c.url === FACTS_URL)).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(within(await table()).getAllByTestId(/^password-compliant-/)).toHaveLength(2);
    expect(screen.queryByTestId(`${LIST}-open-in-devices`)).toBeNull();
    fireEvent.click(screen.getByTestId('filter-more-button'));
    for (const fact of DEVICE_FACTS.security.fields) expect(screen.getByTestId(`filter-add-field-${fact.key}`)).toBeInTheDocument();
  });

  it('an account count of 0, Unknown and Not reported look different', async () => {
    serve({ rows: [
      device(1, { localAccounts: 0, adminAccounts: 0 }),
      device(2, { localAccounts: null, adminAccounts: null }),
      summary(3, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture() } }),
    ] });
    render(<PasswordPolicyPage />);
    const t = await table();
    for (const count of ['local', 'admin']) {
      expect([1, 2, 3].map((n) => within(t).getByTestId(`password-${count}-${uuid(n)}`).textContent)).toEqual(['0', 'Unknown', 'Not reported']);
    }
  });

  it.each([['localAccounts', 'Local accounts'], ['adminAccounts', 'Admin accounts']])('"is unknown" on an account count is offered only when the server names the family: %s', async (field, label) => {
    const operators = async (facts: typeof factsNamed) => {
      await open(filterHash({ field: `securityStatus.${field}`, operator: 'greaterThan', value: 1 }), facts);
      if (facts === factsNamed) await screen.findByTestId(`${LIST}-open-in-devices`);
      fireEvent.click(screen.getByTestId(`filter-chip-securityStatus.${field}`));
      const select = await screen.findByRole('combobox', { name: i18n.t('common:filterBar.operator', { field: label }) });
      const offered = [...select.querySelectorAll('option')].map((option) => option.value);
      cleanup();
      forgetDeviceFacts();
      return offered;
    };
    const old = await operators(factsNotFound);
    expect(old).toEqual(['equals', 'notEquals', 'greaterThan', 'greaterThanOrEquals', 'lessThan', 'lessThanOrEquals']);
    expect(await operators(factsNamed)).toEqual([...old, 'isNull', 'isNotNull']);
  });
});
