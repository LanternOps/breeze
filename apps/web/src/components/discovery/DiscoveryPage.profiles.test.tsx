import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterCondition } from '@breeze/shared';

import DiscoveryPage from './DiscoveryPage';
import { assetSummary } from './discoveryAssetFixtures';
import { fetchWithAuth } from '../../stores/auth';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import '@/lib/i18n';

vi.mock('../../stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

const SITE_1 = '11111111-1111-4111-8111-111111111111';
const SITE_2 = '22222222-2222-4222-8222-222222222222';
const orgStoreState = {
  currentOrgId: 'org-1',
  sites: [{ id: SITE_1, name: 'HQ' }, { id: SITE_2, name: 'Branch' }],
  organizations: [], organizationsLoaded: true, error: null, allOrgs: false,
  fetchSites: vi.fn(), selectOrganization: vi.fn(),
};
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) => (selector ? selector(orgStoreState) : orgStoreState),
}));
vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => 'soft') }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));

const res = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const profile = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: `Sweep ${id}`, siteId: SITE_1, enabled: true, subnets: ['10.0.0.0/24'], methods: ['ping'],
  schedule: { type: 'cron', cron: '30 6 * * *', timezone: 'Asia/Tokyo' }, ...over,
});

let profiles: unknown[];
beforeEach(() => {
  vi.clearAllMocks();
  profiles = [profile('p-1')];
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => {
    const path = String(url);
    if (path === '/discovery/profiles') return res({ data: profiles });
    if (path === `/orgs/sites/${SITE_1}`) return res({ id: SITE_1, name: 'HQ', orgId: 'org-1' });
    if (path === `/orgs/sites/${SITE_2}`) return res({ id: SITE_2, name: 'Branch', orgId: 'org-1' });
    if (path.startsWith('/network/assets/summary')) return res({ data: assetSummary() });
    return res({ data: [] });
  });
});
const table = () => within(screen.getByTestId('responsive-table-desktop'));
const open = async (hash: string, name: string) => {
  window.history.replaceState(null, '', `/discovery#${hash}`);
  render(<DiscoveryPage />);
  await screen.findAllByText(name);
};

describe('DiscoveryPage: what the profile list says', () => {
  it('a profile that is switched off is paused, not active', async () => {
    profiles = [profile('p-1', { enabled: false })];
    await open('profiles', 'Sweep p-1');
    expect(table().getByText('Paused')).toBeInTheDocument();
    expect(table().queryByText('Active')).not.toBeInTheDocument();
  });

  it.each([
    ['a daily scan', { type: 'cron', cron: '30 6 * * *', timezone: 'Asia/Tokyo' }, 'Daily at 06:30 (Asia/Tokyo)'],
    ['a cron the form has no fields for', { type: 'cron', cron: '*/15 * * * *', timezone: 'Europe/Berlin' }, 'Cron: */15 * * * * (Europe/Berlin)'],
    ['a zone nobody stored, which the server reads as UTC', { type: 'cron', cron: '30 6 * * *' }, 'Daily at 06:30 (UTC)'],
    ['an interval, which has no time of day', { type: 'interval', intervalMinutes: 120 }, 'Every 2 hours'],
  ])('names the zone of the schedule: %s', async (_name, schedule, text) => {
    profiles = [profile('p-1', { schedule })];
    await open('profiles', 'Sweep p-1');
    expect(table().getByText(text)).toBeInTheDocument();
  });

  it('names a zone this browser does not know as it is stored', async () => {
    profiles = [profile('p-1', { schedule: { type: 'cron', cron: '30 6 * * *', timezone: 'Mars/Olympus' } })];
    await open('profiles', 'Sweep p-1');
    expect(table().getByText('Daily at 06:30 (Mars/Olympus)')).toBeInTheDocument();
  });

  it.each([
    ['assets', () => screen.getByTestId('network-assets-filter')],
    ['jobs', () => document.body],
  ])('says on %s that the name of a profile is loading, then that it is not available', async (tab, place) => {
    const route = vi.mocked(fetchWithAuth).getMockImplementation()!;
    let answer: (response: Response) => void = () => {};
    vi.mocked(fetchWithAuth).mockImplementation((url, init) =>
      (String(url) === '/discovery/profiles' ? new Promise((resolve) => { answer = resolve; }) : route(url, init)));
    window.history.replaceState(null, '', `/discovery#${tab}&${tab}.profile=${SITE_2}`);
    render(<DiscoveryPage />);
    await waitFor(() => expect(place()).toHaveTextContent('Loading…'));
    expect(place()).not.toHaveTextContent('Unknown profile');
    answer(new Response('{}', { status: 500 }));
    await waitFor(() => expect(place()).toHaveTextContent('Profile name not available'));
  });

  it('opens on one profile, says so, and shows all again', async () => {
    profiles = [profile('p-1'), profile('p-2')];
    await open('profiles&profiles.profile=p-2', 'Sweep p-2');
    expect(table().queryByText('Sweep p-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('discovery-profiles-filter-active')).toHaveTextContent('Profile is Sweep p-2');
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Profile is Sweep p-2' }));
    expect(table().getByText('Sweep p-1')).toBeInTheDocument();
    expect(window.location.hash).toBe('#profiles');
  });

  it('a profile that is not in the list is not called an empty list', async () => {
    await open('profiles&profiles.profile=gone', '1 profile configured');
    expect(screen.getByText(/The profile you opened is not in this list/)).toBeInTheDocument();
    expect(screen.queryByText(/No discovery profiles yet/)).not.toBeInTheDocument();
  });

  it('with a site in the address only the profiles of that site', async () => {
    profiles = [profile('p-1'), profile('p-2', { siteId: SITE_2 })];
    await open(`profiles/site/${SITE_2}`, 'Sweep p-2');
    expect(table().queryByText('Sweep p-1')).not.toBeInTheDocument();
  });

  it('a site without a profile is not called an organization without profiles', async () => {
    await open(`profiles/site/${SITE_2}`, 'This site has no discovery profile. Remove the site filter to see the profiles of the other sites.');
    expect(screen.queryByText(/No discovery profiles yet/)).not.toBeInTheDocument();
  });
});

describe('DiscoveryPage: the site of the changes', () => {
  const BASELINE = 'aaaaaaaa-0000-4000-8000-000000000001';
  const link = `changes/site/${SITE_1}&changes.ack=all&changes.baseline=${BASELINE}`;
  const filtered = (...conditions: FilterCondition[]) => `changes.filters=${encodeListFilter({ operator: 'AND', conditions })}`;
  const anyState: FilterCondition = { field: 'state', operator: 'equals', value: 'all' };
  const before = `#changes/site/${SITE_1}&${filtered(anyState, { field: 'baseline', operator: 'equals', value: BASELINE })}`;
  const ofOneBaseline = 'Changes of one baseline';
  const back = async () => {
    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe(before));
    expect(await screen.findByText(ofOneBaseline)).toBeInTheDocument();
  };

  it('another site takes the baseline off, and Back brings both back', async () => {
    await open(link, ofOneBaseline);
    fireEvent.change(await screen.findByLabelText('Site'), { target: { value: SITE_2 } });
    expect(window.location.hash).toBe(`#changes/site/${SITE_2}&${filtered(anyState)}`);
    await waitFor(() => expect(screen.queryByText(ofOneBaseline)).not.toBeInTheDocument());
    await back();
  });

  it('"Clear filters" takes the site and all filters off, and Back brings them back', async () => {
    await open(link, ofOneBaseline);
    fireEvent.click(screen.getByTestId('network-changes-filter-clear'));
    expect(window.location.hash).toBe('#changes');
    await back();
  });
});
