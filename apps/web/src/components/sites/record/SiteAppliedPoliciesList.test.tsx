import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SiteAppliedPolicies, SiteAppliedPolicyRow } from '@breeze/shared';
import SiteAppliedPoliciesList from './SiteAppliedPoliciesList';
import { fetchWithAuth } from '@/stores/auth';
import { siteDevicesMatching } from '@/lib/siteLinks';
import { groupReference } from '@/components/devices/deviceGroupMenuData';
import { parseListHash } from '@/components/shared/list/useListHashState';
import { expectSamePageClick } from '@/__tests__/expectSamePageClick';

vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const site = { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', orgId: '11111111-2222-4333-8444-555566667777' };
const GROUP = { id: '99999999-8888-4777-8666-555555555555', name: 'Servers' };
const json = (status: number, body: unknown): Response => ({ ok: status < 300, status, json: async () => body }) as Response;
const row = (name: string, extra: Partial<SiteAppliedPolicyRow> = {}): SiteAppliedPolicyRow => ({
  assignmentId: `a-${name}`, policy: { id: `p-${name}`, name }, level: 'partner', group: null,
  roleFilter: null, osFilter: null, matchingDevices: 40, features: ['patch', 'backup'], ...extra,
});
const list = (rows: SiteAppliedPolicyRow[], deviceCount = 40): SiteAppliedPolicies => ({ siteId: site.id, deviceCount, rows });
const show = async (rows: SiteAppliedPolicyRow[], deviceCount = 40) => {
  fetchMock.mockResolvedValue(json(200, list(rows, deviceCount)));
  render(<SiteAppliedPoliciesList site={site} />);
  await screen.findAllByTestId('policy-record-link');
};
/** The table row of a policy (the list also draws phone cards). */
const tableRow = (name: string) => within(within(screen.getByRole('table')).getByText(name).closest('tr') as HTMLElement);

describe('SiteAppliedPoliciesList', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    window.location.hash = '';
  });

  it('reads the policies of its site and shows level, group, count and features', async () => {
    await show([
      row('Everywhere'),
      row('Org baseline', { level: 'organization' }),
      row('Server rules', { level: 'device_group', group: GROUP, matchingDevices: 3, features: ['patch'] }),
    ]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/orgs/sites/${site.id}/applied-policies`);
    expect(screen.getByRole('heading', { name: 'Also applies here' })).toBeInTheDocument();
    expect(screen.getByText(/the closest level wins/)).toBeInTheDocument();
    const everywhere = tableRow('Everywhere');
    expect(everywhere.getByTestId('policy-record-link')).toHaveAttribute('href', '/configuration-policies/p-Everywhere');
    expect(everywhere.getByText('All organizations')).toBeInTheDocument();
    expect(everywhere.getByText('All 40')).toBeInTheDocument();
    expect(everywhere.getByText('Patches, Backup')).toBeInTheDocument();
    expect(tableRow('Org baseline').getByText('Organization')).toBeInTheDocument();
    const servers = tableRow('Server rules');
    expect(servers.getByText('Device group')).toBeInTheDocument();
    expect(servers.getByText('Servers')).toBeInTheDocument();
    expect(servers.getByText('3 of 40')).toBeInTheDocument();
  });

  it('names an assignment\'s filters, and says "of" even when a group or a filter covers every device', async () => {
    await show([
      row('Windows', { osFilter: ['windows'], matchingDevices: 36 }),
      row('Both', { osFilter: ['windows', 'linux'], roleFilter: ['server'], matchingDevices: 40 }),
      row('Group of all', { level: 'device_group', group: GROUP }),
    ]);
    expect(tableRow('Windows').getByText('Windows only')).toBeInTheDocument();
    expect(tableRow('Windows').getByText('36 of 40')).toBeInTheDocument();
    expect(tableRow('Both').getByText('Windows and Linux only')).toBeInTheDocument();
    expect(tableRow('Both').getByText('Server only')).toBeInTheDocument();
    expect(tableRow('Both').getByText('40 of 40')).toBeInTheDocument();
    expect(tableRow('Group of all').getByText('40 of 40')).toBeInTheDocument();
  });

  it('a count links to the devices it counts; a withheld group shows its level and an unlinked count', async () => {
    const servers = row('Server rules', { level: 'device_group', group: GROUP, matchingDevices: 3 });
    await show([servers, row('Withheld', { level: 'device_group', matchingDevices: 2 })]);
    expect(tableRow('Server rules').getByRole('link', { name: '3 of 40' })).toHaveAttribute('href', siteDevicesMatching(site, servers));
    await expectSamePageClick(tableRow('Server rules').getByRole('link', { name: '3 of 40' }));
    const withheld = tableRow('Withheld');
    expect(withheld.getByText('Device group')).toBeInTheDocument();
    expect(withheld.getByText('2 of 40')).toBeInTheDocument();
    expect(withheld.queryByRole('link', { name: '2 of 40' })).toBeNull();
  });

  it('the name of a device group opens its devices in the organization of the site', async () => {
    await show([row('Server rules', { level: 'device_group', group: GROUP, matchingDevices: 3 })]);
    const [path, hash] = tableRow('Server rules').getByRole('link', { name: 'Servers' }).getAttribute('href')!.split('#');
    expect(path).toBe('/devices');
    expect(new URLSearchParams(hash).get('orgId')).toBe(site.orgId);
    expect(parseListHash(`#${hash}`).filter).toEqual(groupReference(GROUP.id));
  });

  it('a site with no devices says so instead of counting', async () => {
    await show([row('Everywhere', { matchingDevices: 0 })], 0);
    expect(tableRow('Everywhere').getByText('No devices')).toBeInTheDocument();
    expect(screen.queryByText(/All 0/)).toBeNull();
  });

  it('a feature this app does not know yet keeps its type as its name', async () => {
    await show([row('Newer', { features: ['patch', 'made_up_feature'] })]);
    expect(tableRow('Newer').getByText('Patches, made_up_feature')).toBeInTheDocument();
  });

  it('is read-only: no row actions and no selection', async () => {
    await show([row('Everywhere')]);
    expect(document.querySelector('[data-testid*="-menu-"]')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('Remove')).toBeNull();
  });

  it('shows the loading state, then the empty one', async () => {
    let answer!: (res: Response) => void;
    fetchMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    render(<SiteAppliedPoliciesList site={site} />);
    expect(screen.queryByText('No other configuration policies apply here.')).toBeNull();
    expect(await screen.findByTestId('site-applied-policies-state-loading')).toBeInTheDocument();
    answer(json(200, list([])));
    expect(await screen.findByText('No other configuration policies apply here.')).toBeInTheDocument();
  });

  it.each([
    ['a server error', () => Promise.resolve(json(500, {})), 'site-applied-policies-state-error'],
    ['a request that never arrived', () => Promise.reject(new TypeError('offline')), 'site-applied-policies-state-error'],
    ['an answer without rows', () => Promise.resolve(json(200, { data: [] })), 'site-applied-policies-state-error'],
    ['a count over its time limit', () => Promise.resolve(json(503, { code: 'LIST_QUERY_TIMEOUT' })), 'site-applied-policies-state-timeout'],
  ])('%s is not an empty list, and Retry reads again', async (_name, answer, testId) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockImplementation(answer);
    render(<SiteAppliedPoliciesList site={site} />);
    expect(await screen.findByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByText('No other configuration policies apply here.')).toBeNull();
    fetchMock.mockResolvedValue(json(200, list([row('Everywhere')])));
    fireEvent.click(screen.getByTestId('site-applied-policies-state-retry'));
    await screen.findAllByText('Everywhere');
    expect(screen.queryByTestId(testId)).toBeNull();
  });

  it('a refusal shows the denied state', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(json(403, { error: 'Access to this site denied' }));
    render(<SiteAppliedPoliciesList site={site} />);
    expect(await screen.findByTestId('site-applied-policies-state-forbidden')).toBeInTheDocument();
  });

  it('drops the answer for a site it no longer shows', async () => {
    const other = { ...site, id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    let late!: (res: Response) => void;
    fetchMock.mockImplementation((url) => (String(url).includes(site.id)
      ? new Promise((resolve) => { late = resolve; })
      : Promise.resolve(json(200, list([row('Second site')])))));
    const { rerender } = render(<SiteAppliedPoliciesList site={site} />);
    rerender(<SiteAppliedPoliciesList site={other} />);
    await screen.findAllByText('Second site');
    late(json(200, list([row('First site')])));
    await waitFor(() => expect(screen.queryByText('First site')).toBeNull());
    expect(screen.getAllByText('Second site').length).toBeGreaterThan(0);
  });
});
