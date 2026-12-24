vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { wispEntityHref } from '@breeze/shared';
import { entityHref } from '@/components/shared/EntityLink';
import { parseListHash } from '@/components/shared/list/useListHashState';
import { siteDevicesClassTab, siteDevicesMatching, siteDevicesTab, siteOverviewTab, sitePoliciesTab, siteRecordHref } from '@/lib/siteLinks';
import { fetchWithAuth } from '@/stores/auth';
import SiteRecordPage from './SiteRecordPage';
import { SITE_RECORD_TABS } from './siteRecordTabs';

const flags = vi.hoisted(() => ({ messaging: true }));
const perms = vi.hoisted(() => ({ current: [] as Array<{ resource: string; action: string }> }));
vi.mock('@/lib/featureFlags', async (orig) => ({
  ...(await orig<typeof import('@/lib/featureFlags')>()),
  get ENABLE_ENDPOINT_MESSAGING() { return flags.messaging; },
}));
vi.mock('@/lib/permissions', async (orig) => {
  const real = await orig<typeof import('@/lib/permissions')>();
  return {
    ...real,
    usePermissions: () => ({
      permissions: perms.current,
      can: (r: never, a: never) => real.hasPermission(perms.current as never, r, a),
    }),
  };
});
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
}));
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/components/shared/ContactResponsibilitiesCard', () => ({ default: () => null }));
vi.mock('@/components/endpointMessages/SendMessageDialog', () => ({
  default: ({ open }: { open: boolean }) => (open ? <p data-testid="send-dialog" /> : null),
}));
// Which tab a link opens is under test here, not the lists inside.
vi.mock('./SiteDevicesTab', () => ({ default: () => <p data-testid="devices-tab" /> }));
vi.mock('./SitePoliciesTab', () => ({ default: () => <p data-testid="policies-tab" /> }));

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG = '11111111-2222-4333-8444-555566667777';
const GROUP = '99999999-2222-4333-8444-555566667777';
const site = { id: SITE, orgId: ORG };
const RECORD = { ...site, name: 'Main Office', timezone: 'UTC', deviceCount: 3 };
const siteReads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([url, init]) => url === `/orgs/sites/${SITE}` && init?.method !== 'PATCH');

const PANELS = { overview: 'site-overview-facts', devices: 'devices-tab', policies: 'policies-tab', details: 'site-details-save' } as const;

/** Arrives by `href`, as a click on the link does. */
const arrive = (href: string | null) => {
  if (href === null) throw new Error('the builder gave no link');
  const url = new URL(href, 'http://localhost');
  expect(url.pathname).toBe(`/settings/sites/${SITE}`);
  window.history.replaceState({ index: 1 }, '', href);
  return render(<SiteRecordPage siteId={url.pathname.split('/').pop()!} />);
};

beforeEach(() => {
  flags.messaging = true;
  perms.current = [
    { resource: 'sites', action: 'write' },
    { resource: 'devices', action: 'read' },
  ];
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => {
    const body = init?.method === 'PATCH' ? { ...RECORD, ...JSON.parse(String(init.body)) } : RECORD;
    return { ok: true, status: 200, json: async () => body } as Response;
  });
});

describe('every link to the site record opens its tab and keeps its hash', () => {
  it.each<[string, string | null, keyof typeof PANELS]>([
    ['EntityLink', entityHref('site', SITE), 'overview'],
    ['a Wisp link', wispEntityHref('site', SITE, ORG), 'overview'],
    ['the Overview tab', siteOverviewTab(SITE), 'overview'],
    ['the Sites list Edit', siteRecordHref(SITE, 'details'), 'details'],
    ['the Policies tile', sitePoliciesTab(SITE), 'policies'],
    ['a bare Devices tab', siteRecordHref(SITE, 'devices'), 'devices'],
    ['the site device list', siteDevicesTab(site), 'devices'],
    ['the Devices tile, all classes', siteDevicesClassTab(site, 'all'), 'devices'],
    ['the agent count', siteDevicesClassTab(site, 'agent'), 'devices'],
    ['the network count', siteDevicesClassTab(site, 'network'), 'devices'],
    ['the manual count', siteDevicesClassTab(site, 'manual'), 'devices'],
    ['the devices of a partner policy', siteDevicesMatching(site, { level: 'partner', group: null, roleFilter: null, osFilter: null }), 'devices'],
    ['the devices of a group policy', siteDevicesMatching(site, { level: 'device_group', group: { id: GROUP, name: 'Servers' }, roleFilter: ['server'], osFilter: ['windows'] }), 'devices'],
  ])('%s', async (_name, href, tab) => {
    arrive(href);
    expect(await screen.findByTestId(PANELS[tab])).toBeInTheDocument();
    for (const other of SITE_RECORD_TABS.filter((id) => id !== tab)) expect(screen.queryByTestId(PANELS[other])).toBeNull();
    expect(window.location.hash).toBe(new URL(href!, 'http://localhost').hash);
  });

  it('the Overview still links to network monitoring for this site', async () => {
    arrive(entityHref('site', SITE));
    expect(await screen.findByTestId('record-jump-off-networkMonitoring')).toHaveAttribute('href', `/monitoring#assets&site=${SITE}`);
  });

  it("without devices:read a Devices or Policies link opens Overview, and the tab's panel is never mounted", async () => {
    perms.current = [];
    for (const href of [siteDevicesTab(site), sitePoliciesTab(SITE)]) {
      const view = arrive(href);
      expect(await screen.findByTestId('site-overview-facts')).toBeInTheDocument();
      expect(screen.queryByTestId('devices-tab')).toBeNull();
      expect(screen.queryByTestId('policies-tab')).toBeNull();
      expect(window.location.hash).toMatch(/^#overview(&|$)/);
      view.unmount();
    }
  });
});

describe('tab switches and saves', () => {
  it("a tab switch keeps the Devices tab's filter", async () => {
    const href = siteDevicesTab(site)!;
    arrive(href);
    await screen.findByTestId('devices-tab');
    const read = (hash: string) => parseListHash(hash, { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS }).filter;
    const filter = read(window.location.hash);
    expect(filter).not.toBeNull();
    fireEvent.click(screen.getByTestId('site-record-edit'));
    expect(await screen.findByTestId('site-details-save')).toBeInTheDocument();
    expect(window.location.hash).toMatch(/^#details&/);
    expect(read(window.location.hash)).toEqual(filter);
  });

  it('a Details draft survives a tab switch', async () => {
    arrive(siteRecordHref(SITE, 'details'));
    fireEvent.change(await screen.findByLabelText('Site name'), { target: { value: 'Draft name' } });
    for (const [hash, panel] of [['#overview', 'site-overview-facts'], ['#details', 'site-details-save']] as const) {
      act(() => {
        window.location.hash = hash;
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await screen.findByTestId(panel);
    }
    expect(screen.getByLabelText('Site name')).toHaveValue('Draft name');
  });

  it('a save updates the header without a skeleton, and without reading the site again', async () => {
    arrive(siteRecordHref(SITE, 'details'));
    fireEvent.change(await screen.findByLabelText('Site name'), { target: { value: 'Renamed' } });
    let sawLoading = false;
    const watch = new MutationObserver(() => {
      sawLoading ||= screen.queryByTestId('site-record-loading') !== null;
    });
    watch.observe(document.body, { childList: true, subtree: true });
    fireEvent.click(screen.getByTestId('site-details-save'));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Renamed'));
    await waitFor(() => expect(screen.getByTestId('site-record-save-status')).toHaveTextContent(/Saved at/));
    watch.disconnect();
    expect(sawLoading).toBe(false);
    expect(siteReads()).toHaveLength(1);
  });
});

it('Edit is the one button in front; Send message goes under More beside it', async () => {
  perms.current = [...perms.current, { resource: 'endpoint_messages', action: 'send' }];
  arrive(entityHref('site', SITE));
  expect(await screen.findByTestId('site-record-edit')).toBeInTheDocument();
  expect(screen.queryByTestId('site-send-message')).toBeNull();
  fireEvent.click(screen.getByTestId('site-record-more'));
  fireEvent.click(within(screen.getByRole('menu')).getByTestId('site-send-message'));
  expect(await screen.findByTestId('send-dialog')).toBeInTheDocument();
});
