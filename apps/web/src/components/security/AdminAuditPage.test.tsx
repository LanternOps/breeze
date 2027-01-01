import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceListSecurityStatusProjection, DeviceSummary } from '@breeze/shared';

import '@/lib/i18n';
import { json, serveDeviceList, summary, uuid } from '../devices/list/deviceListTestKit';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));

import { i18n, loadLocale } from '@/lib/i18n';
import AdminAuditPage from './AdminAuditPage';
import { COUNTS_URL, countsAnswer, countsCalls, notReportedFixture, securityStatusFixture } from './securityTestFixtures';

const fetchMock = vi.mocked(fetchWithAuth);
const LIST = 'admin-audit-list';
const AUDIT = '/security/admin-audit';
const ORG_A = 'org-a';
const SUMMARY = { totalDevices: 9, devicesWithIssues: 3, notReported: 2, totalAdmins: 21, defaultAccounts: 4, weakPasswords: 0, staleAccounts: 5 };

const device = (n: number, p: Partial<DeviceListSecurityStatusProjection>, over: Partial<DeviceSummary> = {}) =>
  summary(n, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: securityStatusFixture(p) }, ...over });
const ROWS = () => [
  device(1, { adminAccounts: 7 }),
  device(2, { adminAccounts: 0 }),
  device(3, { adminAccounts: null }),
  summary(4, { orgId: ORG_A, orgName: 'Alpha Org', projections: { securityStatus: notReportedFixture() } }),
];
const account = (username: string, over: object = {}) =>
  ({ username, isBuiltIn: false, enabled: true, lastLogin: '2026-06-20T12:00:00Z', passwordAgeDays: 0, issues: [], ...over });
const audited = (n: number, adminAccounts: unknown[], over: object = {}) => ({
  deviceId: uuid(n), deviceName: `host-${n}`, deviceDisplayName: null, os: 'macos', reported: true,
  adminAccounts, totalAdmins: adminAccounts.length, hasIssues: false, issueTypes: [], ...over,
});
const ADMINS = [account('root', { isBuiltIn: true, lastLogin: '', issues: ['default_account'] }), account('ada', { passwordAgeDays: 12 })];

type Audit = (query: URLSearchParams, init?: RequestInit) => Response | Promise<Response>;
const auditOf = (data: unknown[], totalPages = 1): Audit => () => json({ data, summary: SUMMARY, pagination: { page: 1, limit: 50, total: data.length, totalPages } });

function serve(audit: Audit = auditOf([audited(1, ADMINS)]), over: { counts?: Response; summary?: Response } = {}) {
  const server = serveDeviceList(fetchMock, () => ({ rows: ROWS(), total: 4 }), (url, body) => {
    if (url === COUNTS_URL && over.counts) return over.counts.clone();
    return countsAnswer({ total: 9, counted: 6, notReported: 2 })(url, body) ?? json({ data: [] });
  });
  const base = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url, init) => {
    if (!String(url).startsWith(AUDIT)) return base(url, init);
    if (String(url).endsWith('page=1&limit=1')) return over.summary?.clone() ?? json({ data: [], summary: SUMMARY });
    return audit(new URL(String(url), 'http://x').searchParams, init);
  });
  return server;
}
const table = () => screen.findByTestId(`${LIST}-table`);
const lastQuery = (server: ReturnType<typeof serve>) => server.queries[server.queries.length - 1];
const openDetails = (n: number) => fireEvent.click(screen.getAllByTestId(`${LIST}-inline-security-details-agent:${uuid(n)}`)[0]!);
const auditCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(AUDIT) && !String(url).endsWith('page=1&limit=1'));
const WINDOWS = { field: 'osType', operator: 'equals', value: 'windows' };
/** What the browser does with a link to the page's own address. */
const followLink = (link: HTMLElement) => act(() => { window.location.hash = new URL(link.getAttribute('href')!, 'http://x').hash; });
const accountsOf = (el: HTMLElement) => within(el).getAllByTestId('admin-account').map((row) => row.textContent);

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.history.replaceState(null, '', AUDIT);
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, organizations: [{ id: ORG_A, name: 'Alpha Org' }] } as never);
});

describe('Admin audit on the shared device list', () => {
  it('starts with the device that has the most administrators, and sorts by them', async () => {
    const server = serve();
    render(<AdminAuditPage />);
    const list = await table();
    expect(server.queries[0]).toMatchObject({ class: 'agent', sort: { key: 'securityStatus.adminAccounts', dir: 'desc' }, include: [{ name: 'securityStatus', args: {} }] });
    fireEvent.click(within(within(list).getByRole('columnheader', { name: /^Admin accounts/ })).getByRole('button'));
    await waitFor(() => expect(lastQuery(server)!.sort).toEqual({ key: 'securityStatus.adminAccounts', dir: 'asc' }));
  });

  it('tells a device without administrators from one whose number is not known, and from one that never reported', async () => {
    serve();
    render(<AdminAuditPage />);
    const list = await table();
    const cells = [1, 2, 3, 4].map((n) => within(list).getByTestId(`password-admin-${uuid(n)}`).textContent);
    expect(cells).toEqual(['7', '0', 'Unknown', 'Not reported']);
  });

  it('gives a row the actions of every device list', async () => {
    serve();
    render(<AdminAuditPage />);
    await table();
    fireEvent.click(screen.getAllByTestId(`${LIST}-menu-agent:${uuid(1)}`)[0]!);
    expect((await screen.findAllByRole('menuitem')).length).toBeGreaterThan(3);
  });

  it.each([
    ['Windows', { field: 'osType', operator: 'equals', value: 'windows' }],
    ['More than 2 administrators', { field: 'securityStatus.adminAccounts', operator: 'greaterThan', value: 2 }],
    ['Not reported', { field: 'securityStatus.reported', operator: 'equals', value: false }],
  ])('the %s quick filter asks the server for those devices', async (label, condition) => {
    const server = serve();
    render(<AdminAuditPage />);
    await table();
    fireEvent.click(within(screen.getByTestId('quick-add-chips')).getByRole('button', { name: label }));
    await waitFor(() => expect(lastQuery(server)!.filter).toEqual({ operator: 'AND', conditions: [condition] }));
  });

  it.each([
    ['#os=linux&q=pc', 'pc', [{ field: 'osType', operator: 'equals', value: 'linux' }]],
    ['#issue=not_reported', undefined, [{ field: 'securityStatus.reported', operator: 'equals', value: false }]],
  ])('a link from before the shared list (%s) opens the same devices', async (hash, search, conditions) => {
    window.history.replaceState(null, '', `${AUDIT}${hash}`);
    const server = serve();
    render(<AdminAuditPage />);
    await waitFor(() => expect(lastQuery(server)?.filter).toEqual({ operator: 'AND', conditions }));
    expect(lastQuery(server)!.search).toBe(search);
    expect(screen.queryByTestId('admin-accounts')).toBeNull();
  });

  it('adopts such a link also while the page is open, and asks for nothing else first', async () => {
    window.history.replaceState(null, '', `${AUDIT}#os=macos`);
    const server = serve();
    render(<AdminAuditPage />);
    await table();
    expect(server.queries.every((q) => JSON.stringify(q.filter).includes('macos'))).toBe(true);
    act(() => { window.location.hash = '#os=linux'; });
    await waitFor(() => expect(lastQuery(server)!.filter).toEqual({ operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'linux' }] }));
  });

  it('holds the list for a link to the devices without issues, which the list cannot be asked for, and offers the rest of the link', async () => {
    window.history.replaceState(null, '', `${AUDIT}#issue=no_issues&os=windows&q=host`);
    const server = serve();
    render(<AdminAuditPage />);
    expect(await screen.findByText("This link's filter cannot be applied here")).toBeInTheDocument();
    expect(server.queries).toHaveLength(0);
    const note = screen.getByTestId('admin-audit-old-link');
    expect(note).toHaveTextContent('The device list cannot show only the devices without issues.');
    followLink(within(note).getByRole('link', { name: 'Open the list without that condition' }));
    await waitFor(() => expect(lastQuery(server)).toMatchObject({ search: 'host', filter: { operator: 'AND', conditions: [WINDOWS] } }));
    expect(screen.queryByTestId('admin-audit-old-link')).toBeNull();
  });

  it('a link to an issue keeps its operating system and its search: the accounts drawer opens with them', async () => {
    window.history.replaceState(null, '', `${AUDIT}#issue=stale_account&os=windows&q=alice&page=3`);
    const server = serve(auditOf([audited(1, [account('alice', { issues: ['stale_account'] }), account('bob', { issues: ['stale_account'] })])]));
    render(<AdminAuditPage />);
    const drawer = await screen.findByTestId('admin-accounts');
    await waitFor(() => expect(accountsOf(drawer)).toEqual([expect.stringMatching(/^alice/)]));
    expect(auditCalls().map(([url]) => String(url))).toEqual([`${AUDIT}?page=1&limit=100&search=alice&issue=stale_account&os=windows`]);
    expect(within(drawer).getByTestId('admin-accounts-search')).toHaveValue('alice');
    expect(within(drawer).getByTestId('admin-accounts-os')).toHaveValue('windows');
    // The list behind it is not searched for a device named after an account.
    // The drawer also asks by hostname whose the devices of its rows are.
    const listed = server.queries.filter((q) => !JSON.stringify(q.filter).includes('"hostname"'));
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((q) => q.search === undefined && JSON.stringify(q.filter?.conditions) === JSON.stringify([WINDOWS]))).toBe(true);
    expect(window.location.hash).not.toMatch(/issue=|[&#](os|q|page)=/);
    // All of the link is applied, so nothing is said.
    expect(screen.queryByTestId('admin-audit-old-link')).toBeNull();
  });

  it('a link with a search says that the list looks for devices only, and leads to the accounts', async () => {
    window.history.replaceState(null, '', `${AUDIT}#os=windows&q=alice`);
    const server = serve(auditOf([audited(1, [account('alice')])]));
    render(<AdminAuditPage />);
    await waitFor(() => expect(lastQuery(server)).toMatchObject({ search: 'alice', filter: { conditions: [WINDOWS] } }));
    const note = await screen.findByTestId('admin-audit-old-link');
    expect(note).toHaveTextContent('This link also searched the names of accounts for “alice”. The device list searches devices only.');
    followLink(within(note).getByRole('link', { name: 'Search the accounts' }));
    await waitFor(() => expect(accountsOf(screen.getByTestId('admin-accounts'))).toEqual([expect.stringMatching(/^alice/)]));
    expect(String(auditCalls().at(-1)![0])).toContain('search=alice&os=windows');
  });
});

describe('Admin audit: the numbers', () => {
  it('count devices over the list, and open them', async () => {
    const server = serve();
    render(<AdminAuditPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-total')).toHaveTextContent('Total Devices9'));
    expect(screen.getByTestId('admin-audit-stat-not-reported')).toHaveTextContent('Not reported2');
    // 9 devices, 2 without a report, 6 with a number.
    expect(screen.getByTestId('admin-audit-stat-unknown')).toHaveTextContent('1');
    fireEvent.click(screen.getByTestId('admin-audit-stat-not-reported').closest('a')!);
    await waitFor(() => expect(lastQuery(server)!.filter).toEqual(countsCalls(server)[0]!.counts.find((c) => c.key === 'notReported')!.filter));
  });

  it('say that the age of a password is not reported, never that no password is old', async () => {
    serve();
    render(<AdminAuditPage />);
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-old-passwords')).toHaveTextContent('Passwords older than 180 daysNot reported'));
  });

  it.each([['devices', { counts: json({}, 500) }], ['accounts', { summary: json({}, 500) }]])('that could not be read (%s) are dashes, and Retry reads them again', async (_name, over: { counts?: Response; summary?: Response }) => {
    serve(undefined, over);
    render(<AdminAuditPage />);
    const retry = await screen.findByTestId('admin-audit-counts-error-retry');
    expect(screen.getByTestId(over.counts ? 'admin-audit-stat-total' : 'admin-audit-stat-admins')).toHaveTextContent('—');
    await table();
    serve();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('admin-audit-counts-error')).toBeNull());
    expect(screen.getByTestId('admin-audit-stat-admins')).toHaveTextContent('21');
  });
});

describe('Admin audit: the administrators of a device', () => {
  it('names them, asking for that device in its own organization', async () => {
    serve(auditOf([audited(11, [account('stranger')]), audited(1, ADMINS)]));
    render(<AdminAuditPage />);
    await table();
    openDetails(1);
    const drawer = await screen.findByTestId('admin-audit-details');
    await within(drawer).findByText('root');
    expect(accountsOf(drawer)).toEqual(['rootBuilt-inYesNot reportedNot reportedDefault', expect.stringMatching(/^adaCustomYes.*2026.*12 daysNone$/)]);
    expect(within(drawer).getByRole('link', { name: 'host-1' })).toHaveAttribute('href', `/devices/${uuid(1)}`);
    const [url, init] = auditCalls()[0]!;
    expect(new URL(String(url), 'http://x').searchParams.get('search')).toBe('host-1');
    expect(init).toMatchObject({ orgIdOverride: ORG_A });
    expect(window.location.hash).toContain(`details=${uuid(1)}`);
  });

  it('looks for the device on every page of those whose name holds its name', async () => {
    serve((query) => json({ data: [query.get('page') === '2' ? audited(1, ADMINS) : audited(11, [account('stranger')])], pagination: { totalPages: 2 } }));
    render(<AdminAuditPage />);
    await table();
    openDetails(1);
    expect(await screen.findByText('root')).toBeInTheDocument();
    expect(screen.queryByText('stranger')).toBeNull();
  });

  it('says how many the device counted without a name', async () => {
    serve(auditOf([audited(1, ADMINS, { totalAdmins: 7 })]));
    render(<AdminAuditPage />);
    await table();
    openDetails(1);
    expect(await screen.findByTestId('admin-audit-details-unnamed')).toHaveTextContent('5 more administrators, whose names the device did not send.');
  });

  it('says that a device sent none, never that it has none', async () => {
    serve(auditOf([audited(4, [], { reported: false })]));
    render(<AdminAuditPage />);
    await table();
    openDetails(4);
    expect(await screen.findByTestId('admin-audit-details-not-reported')).toHaveTextContent('Not reported');
    expect(screen.queryByTestId('admin-audit-details-none')).toBeNull();
  });

  it('says that the number is unknown when the device sent a report without its administrators, as its row does', async () => {
    serve(auditOf([audited(3, [], { reported: false })]));
    render(<AdminAuditPage />);
    await table();
    openDetails(3);
    expect(await screen.findByTestId('admin-audit-details-unknown')).toHaveTextContent('Number of admins unknown');
    expect(screen.queryByTestId('admin-audit-details-not-reported')).toBeNull();
  });

  it('says that the audit leaves the device out, without a Retry that could not help', async () => {
    serve(auditOf([]));
    render(<AdminAuditPage />);
    await table();
    openDetails(1);
    expect(await screen.findByTestId('admin-audit-details-left-out')).toHaveTextContent('The audit does not cover this device');
    expect(screen.queryByTestId('admin-audit-details-error-retry')).toBeNull();
  });

  it.each<[string, Audit]>([['fails', () => json({}, 500)]])('offers Retry when the read %s', async (_name, audit) => {
    serve(audit);
    render(<AdminAuditPage />);
    await table();
    openDetails(1);
    const retry = await screen.findByTestId('admin-audit-details-error-retry');
    serve();
    fireEvent.click(retry);
    expect(await screen.findByText('root')).toBeInTheDocument();
  });

  it('writes the last login as the language of the console does', async () => {
    await loadLocale('de-DE');
    await i18n.changeLanguage('de-DE');
    try {
      serve();
      render(<AdminAuditPage />);
      await table();
      openDetails(1);
      expect((await screen.findByText('ada')).closest('tr')).toHaveTextContent(/20\.0?6\.2026.*12 Tage/);
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('Admin audit: the accounts with an issue', () => {
  const byIssue: Audit = (query) => json({
    data: query.get('issue') === 'stale_account' ? [audited(2, [account('old', { issues: ['stale_account'] })])] : [audited(1, ADMINS), audited(3, [], { totalAdmins: 2, issueTypes: ['default_account'] })],
    pagination: { totalPages: 1 },
  });

  it('are listed with their device from their number, beside the filter of the list', async () => {
    window.history.replaceState(null, '', `${AUDIT}#q=host`);
    serve(byIssue);
    render(<AdminAuditPage />);
    await table();
    fireEvent.click(screen.getByTestId('admin-audit-stat-default'));
    const drawer = await screen.findByTestId('admin-accounts');
    await within(drawer).findByText('root');
    // Only the accounts with the issue; a device that sent a number without names says so.
    expect(accountsOf(drawer)).toEqual([expect.stringMatching(/^roothost-1/), 'Name not senthost-3Alpha Org']);
    expect(window.location.hash).toMatch(/^#q=host&.*accounts=default_account$/);
    fireEvent.change(within(drawer).getByTestId('admin-accounts-issue'), { target: { value: 'stale_account' } });
    expect(await within(drawer).findByText('old')).toBeInTheDocument();
    expect(within(drawer).queryByText('root')).toBeNull();
    fireEvent.click(within(drawer).getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByTestId('admin-accounts')).toBeNull());
    expect(window.location.hash).toMatch(/^#q=host(?!.*accounts)/);
  });

  const ANY: Audit = (query) => json(query.get('issue') === 'any_issue'
    ? { data: [audited(1, ADMINS), audited(2, [account('old', { issues: ['stale_account'] }), account('fine')]), audited(3, [], { totalAdmins: 2, issueTypes: ['default_account'] })], pagination: { totalPages: 1, total: 3 } }
    : { data: [audited(9, [account('everyone')])], pagination: { totalPages: 1, total: 1 } });

  it('of any kind open from "With Issues": exactly the devices it counts', async () => {
    serve(ANY);
    render(<AdminAuditPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-issues')).toHaveTextContent('With Issues3'));
    fireEvent.click(screen.getByRole('button', { name: /With Issues/ }));
    const drawer = await screen.findByTestId('admin-accounts');
    await within(drawer).findByText('root');
    // The accounts with an issue, whichever it is; a device that did not name them is there too.
    expect(accountsOf(drawer)).toEqual([expect.stringMatching(/^roothost-1/), expect.stringMatching(/^oldhost-2/), 'Name not senthost-3Alpha Org']);
    expect(auditCalls().map(([url]) => String(url))).toEqual([`${AUDIT}?page=1&limit=100&issue=any_issue`]);
    expect(within(drawer).getByTestId('admin-accounts-issue')).toHaveDisplayValue('Any issue');
    // The list is of accounts and the number of devices: the drawer says how many those are.
    expect(within(drawer).getByTestId('admin-accounts-read')).toHaveTextContent('3 of 3 devices read');
    expect(window.location.hash).toMatch(/[#&]accounts=any_issue$/);
  });

  it('of any kind open from a link', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=any_issue`);
    serve(ANY);
    render(<AdminAuditPage />);
    expect(await screen.findByText('old')).toBeInTheDocument();
    expect(screen.queryByText('fine')).toBeNull();
  });

  describe('of several organizations', () => {
    /** The device list answers for the hostnames it is asked for. */
    const serveOwners = (owners: Record<string, string>, devices = 2) => {
      serve(auditOf(Array.from({ length: devices }, (_, i) => audited(i + 1, [account(`admin-${i + 1}`)]))));
      const base = fetchMock.getMockImplementation()!;
      const asked: string[][] = [];
      fetchMock.mockImplementation(async (url, init) => {
        const query = url === '/devices/query' ? JSON.parse(String(init?.body)) : null;
        const condition = query?.filter?.conditions?.[0];
        if (condition?.field !== 'hostname') return base(url, init);
        asked.push(condition.value);
        const rows = condition.value.flatMap((host: string) => (owners[host] ? [summary(Number(host.split('-')[1]), { orgName: owners[host] })] : []));
        return json({ data: rows, pagination: { page: 1, pageSize: 100, total: rows.length }, appliedSort: null, evaluatedAt: new Date(0).toISOString() });
      });
      return asked;
    };
    const organizations = () => screen.getAllByTestId('admin-account-organization').map((cell) => cell.textContent);

    it('each name their customer, and say so where it is not known', async () => {
      window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
      serveOwners({ 'host-1': 'Alpha Org' });
      render(<AdminAuditPage />);
      const drawer = await screen.findByTestId('admin-accounts');
      await waitFor(() => expect(organizations()).toEqual(['Alpha Org', 'Unknown']));
      expect(within(drawer).getByRole('columnheader', { name: 'Organization' })).toBeInTheDocument();
    });

    it('name it also past the first hundred devices', async () => {
      window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
      const asked = serveOwners(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`host-${i + 1}`, `Org ${i + 1}`])), 120);
      render(<AdminAuditPage />);
      await waitFor(() => expect(organizations()).toEqual(Array.from({ length: 120 }, (_, i) => `Org ${i + 1}`)));
      // One answer holds at most a hundred devices.
      expect(Math.max(...asked.map((hosts) => hosts.length))).toBeLessThanOrEqual(100);
    });

    it('keep the names already read while more devices are read', async () => {
      window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
      const ONE = audited(1, [account('admin-1')]);
      serveOwners({ 'host-1': 'Alpha Org', 'host-2': 'Beta Org' });
      const base = fetchMock.getMockImplementation()!;
      let lookups = 0;
      fetchMock.mockImplementation(async (url, init) => {
        if (String(url).startsWith(`${AUDIT}?`)) {
          const page = new URL(String(url), 'http://x').searchParams.get('page');
          return json({ data: page === '1' ? [ONE] : [audited(2, [account('admin-2')])], pagination: { totalPages: 2, total: 2 } });
        }
        // The names of the second step never come.
        if (url === '/devices/query' && String(init?.body).includes('"hostname"') && ++lookups > 1) return new Promise<Response>(() => {});
        return base(url, init);
      });
      render(<AdminAuditPage />);
      await waitFor(() => expect(organizations()).toEqual(['Alpha Org']));
      fireEvent.click(screen.getByRole('button', { name: 'Read more' }));
      await screen.findByText('admin-2');
      expect(organizations()).toEqual(['Alpha Org', '']);
    });

    it('name none with one organization in view: the header says it', async () => {
      useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never);
      window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
      const asked = serveOwners({ 'host-1': 'Alpha Org' });
      render(<AdminAuditPage />);
      const drawer = await screen.findByTestId('admin-accounts');
      await within(drawer).findByText('admin-1');
      expect(screen.queryByTestId('admin-account-organization')).toBeNull();
      expect(within(drawer).queryByRole('columnheader', { name: 'Organization' })).toBeNull();
      expect(asked).toEqual([]);
    });
  });

  it('open from a link', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=stale_account`);
    serve(byIssue);
    render(<AdminAuditPage />);
    expect(await screen.findByText('old')).toBeInTheDocument();
  });

  it('counted without a name stay in the list of all', async () => {
    serve(auditOf([audited(1, ADMINS, { totalAdmins: 5 })]));
    window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
    render(<AdminAuditPage />);
    const drawer = await screen.findByTestId('admin-accounts');
    await waitFor(() => expect(accountsOf(drawer)).toHaveLength(3));
    expect(accountsOf(drawer)[2]).toContain('3 more administrators, whose names the device did not send.');
  });

  it('close by taking back the step that opening added', async () => {
    serve();
    render(<AdminAuditPage />);
    await table();
    await waitFor(() => expect(screen.getByTestId('admin-audit-stat-admins')).toHaveTextContent('21'));
    const back = vi.spyOn(window.history, 'back');
    fireEvent.click(screen.getByTestId('admin-audit-stat-admins').closest('button')!);
    const drawer = await screen.findByTestId('admin-accounts');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('admin-accounts')).toBeNull());
    expect(back).toHaveBeenCalledTimes(1);
    expect(window.location.hash).not.toContain('accounts');
  });

  it('are found by the name of the account', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
    serve();
    render(<AdminAuditPage />);
    await screen.findByText('root');
    fireEvent.change(screen.getByTestId('admin-accounts-search'), { target: { value: 'ADA' } });
    await waitFor(() => expect(String(auditCalls().at(-1)![0])).toBe(`${AUDIT}?page=1&limit=100&search=ADA`));
    await waitFor(() => expect(accountsOf(screen.getByTestId('admin-accounts'))).toEqual([expect.stringMatching(/^ada/)]));
  });

  /** Three pages of the audit: devices without administrators, then one with some. */
  const threePages: Audit = (query) => json({
    data: query.get('page') === '3' ? [audited(3, ADMINS)] : [audited(Number(query.get('page')), [])],
    pagination: { totalPages: 3, total: 201 },
  });

  it('reads on past devices without administrators, and says how far it read', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
    serve(threePages);
    render(<AdminAuditPage />);
    const drawer = await screen.findByTestId('admin-accounts');
    await waitFor(() => expect(accountsOf(drawer)).toHaveLength(2));
    expect(auditCalls().map(([url]) => new URL(String(url), 'http://x').searchParams.get('page'))).toEqual(['1', '2', '3']);
    expect(within(drawer).getByTestId('admin-accounts-read')).toHaveTextContent('201 of 201 devices read');
    expect(within(drawer).queryByRole('button', { name: 'Read more' })).toBeNull();
  });

  it('adds the accounts of the next devices, keeps how far it read in the address, and reads no page twice', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
    serve((query) => json({ data: [audited(Number(query.get('page')), [account(`admin-${query.get('page')}`)])], pagination: { totalPages: 2, total: 150 } }));
    const { unmount } = render(<AdminAuditPage />);
    const drawer = await screen.findByTestId('admin-accounts');
    await within(drawer).findByText('admin-1');
    expect(within(drawer).getByTestId('admin-accounts-read')).toHaveTextContent('100 of 150 devices read');
    fireEvent.click(within(drawer).getByRole('button', { name: 'Read more' }));
    expect(await within(drawer).findByText('admin-2')).toBeInTheDocument();
    expect(within(drawer).getByText('admin-1')).toBeInTheDocument();
    expect(auditCalls()).toHaveLength(2);
    expect(window.location.hash).toContain('accountpage=2');
    unmount();
    render(<AdminAuditPage />);
    expect(await screen.findByText('admin-2')).toBeInTheDocument();
    expect(screen.getByText('admin-1')).toBeInTheDocument();
  });

  it('keeps its search in the address', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
    serve();
    render(<AdminAuditPage />);
    await screen.findByText('root');
    fireEvent.change(screen.getByTestId('admin-accounts-search'), { target: { value: 'ada' } });
    await waitFor(() => expect(window.location.hash).toContain('accountq=ada'));
  });

  it('of another issue do not stay under the new choice', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=default_account`);
    serve((query) => (query.get('issue') === 'stale_account' ? new Promise<Response>(() => {}) : byIssue(query)));
    render(<AdminAuditPage />);
    const drawer = await screen.findByTestId('admin-accounts');
    await within(drawer).findByText('root');
    fireEvent.change(within(drawer).getByTestId('admin-accounts-issue'), { target: { value: 'stale_account' } });
    expect(within(drawer).queryByText('root')).toBeNull();
    expect(within(drawer).queryByTestId('admin-accounts-none')).toBeNull();
  });

  it('of the former organization do not stay after a switch, nor arrive late', async () => {
    window.history.replaceState(null, '', `${AUDIT}#accounts=all`);
    let late!: (value: Response) => void;
    const answers = [new Promise<Response>((resolve) => { late = resolve; }), new Promise<Response>(() => {})];
    serve(() => answers.shift()!);
    render(<AdminAuditPage />);
    await waitFor(() => expect(auditCalls()).toHaveLength(1));
    act(() => useOrgStore.setState({ currentOrgId: ORG_A, allOrgs: false } as never));
    await waitFor(() => expect(auditCalls()).toHaveLength(2));
    await act(async () => { late(json({ data: [audited(1, ADMINS)], pagination: { totalPages: 1 } })); });
    expect(screen.queryByText('root')).toBeNull();
  });
});
