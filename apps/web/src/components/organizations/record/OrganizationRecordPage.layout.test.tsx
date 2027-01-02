vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));
import { useEffect } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { wispEntityHref } from '@breeze/shared';
import '@/lib/i18n';
import { deviceListCrumbHref } from '@/components/devices/deviceListCrumbHref';
import { destinationTarget } from '@/components/layout/orgSwitcherDestinations';
import { entityHref } from '@/components/shared/EntityLink';
import { repairHref } from '@/lib/orgReadiness';
import { orgTickets } from '@/lib/siteLinks';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import OrganizationRecordPage from './OrganizationRecordPage';
import { ORG_RECORD_TABS, TAB_PERMISSION, type OrgRecordTab } from './orgRecordTabs';

type Grant = { resource: string; action: string };
const perms = vi.hoisted(() => ({ current: [] as Array<{ resource: string; action: string }> | undefined }));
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
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p1' } }),
}));
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('@/components/endpointMessages/SendMessageDialog', () => ({ default: () => null }));
// Which tab opens is under test here, not what is inside it.
const mounts = vi.hoisted(() => [] as string[]);
const panel = vi.hoisted(() => (tab: string) => ({
  default: function Panel() {
    useEffect(() => void mounts.push(tab), []);
    return <p data-testid={`panel-${tab}`} />;
  },
}));
vi.mock('./OrgOverviewTab', () => panel('overview'));
vi.mock('@/components/settings/ContactsCard', () => panel('contacts'));
vi.mock('./OrgSitesTab', () => panel('sites'));
vi.mock('./OrgDevicesTab', () => panel('devices'));
vi.mock('./OrgTicketsTab', () => panel('tickets'));
vi.mock('./OrgBillingTab', () => panel('billing'));
vi.mock('./OrgServiceTab', () => panel('service'));
vi.mock('./OrgDocumentsTab', () => panel('documents'));
vi.mock('@/components/trustCenter/TrustCenterTab', () => panel('trust'));
vi.mock('./OrgUsersTab', () => panel('users'));
vi.mock('./OrgActivityTab', () => panel('activity'));

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const CONTACT = '33333333-3333-4333-8333-333333333333';
const RECORD = { id: ORG, name: 'Acme Dental', status: 'active', type: 'customer', createdAt: '2026-01-05T00:00:00.000Z' };
const summaryOf = (orgId: string, name: string) => ({
  orgId,
  sites: { count: 1 },
  contacts: { count: 1, primary: { id: 'c1', name, email: null, phone: null } },
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const recordPath = `/orgs/organizations/${ORG}`;
type Handler = (path: string, init?: RequestInit) => Response | Promise<Response> | undefined;
/** `handler` first; without an answer from it, the usual one. */
const serve = (handler: Handler = () => undefined) =>
  vi.mocked(fetchWithAuth).mockImplementation(async (path, init) => {
    const own = await handler(String(path), init);
    if (own) return own;
    if (path === recordPath) return json(RECORD);
    if (path === `${recordPath}/summary`) return json(summaryOf(ORG, 'Dana Reed'));
    return json({ data: [] });
  });
/** An answer that takes a moment, so that a loading state would be drawn. */
const slowly = async (res: Response) => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  return res;
};
const readsOf = (path: string) => vi.mocked(fetchWithAuth).mock.calls.filter(([url]) => url === path);

/** Arrives by `href`, as a click on the link does. */
const arrive = (href: string | null) => {
  if (href === null) throw new Error('the builder gave no link');
  const url = new URL(href, 'http://localhost');
  expect(url.pathname).toBe(`/organizations/${ORG}`);
  window.history.replaceState({ index: 1 }, '', href);
  return render(<OrganizationRecordPage orgId={url.pathname.split('/').pop()!} />);
};
const onlyPanel = async (tab: OrgRecordTab) => {
  expect(await screen.findByTestId(`panel-${tab}`)).toBeInTheDocument();
  for (const other of ORG_RECORD_TABS.filter((id) => id !== tab)) expect(screen.queryByTestId(`panel-${other}`)).toBeNull();
};
/** Whether `testId` was on screen at any moment while `run` ran. */
const watchFor = async (testId: string, run: () => Promise<void>): Promise<boolean> => {
  let seen = false;
  const observer = new MutationObserver(() => {
    seen ||= screen.queryByTestId(testId) !== null;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  await run();
  observer.disconnect();
  return seen;
};

beforeEach(() => {
  perms.current = [{ resource: '*', action: '*' }];
  showToast.mockReset();
  mounts.length = 0;
  vi.mocked(fetchWithAuth).mockReset();
  serve();
  // The Users tab is for full-partner members only.
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.com', canManagePartnerWide: true } as never });
  useOrgStore.setState({
    currentOrgId: OTHER,
    allOrgs: false,
    organizationsLoaded: true,
    serviceManagementMode: 'native',
    organizations: [{ id: OTHER, partnerId: 'p1', name: 'Beta Legal', status: 'active', createdAt: '' }],
    fetchOrganizations: async () => undefined,
  } as never);
});

describe('every link to the organization record opens its tab and keeps its hash', () => {
  it.each<[string, string | null, OrgRecordTab]>([
    ['EntityLink, the board, the palette, search and breadcrumbs', entityHref('org', ORG), 'overview'],
    ['a Wisp link', wispEntityHref('organization', ORG, ORG), 'overview'],
    ['the switcher: Overview', destinationTarget('overview', ORG), 'overview'],
    ['the switcher: Sites', destinationTarget('sites', ORG), 'sites'],
    ['the switcher: Billing', destinationTarget('billing', ORG), 'billing'],
    ['the board: no site', repairHref('sites', ORG), 'sites'],
    ['the board: no devices', repairHref('devices', ORG), 'devices'],
    ['the board: no contact', repairHref('contacts', ORG), 'contacts'],
    ['the board: no contract', repairHref('billing', ORG), 'billing'],
    ["the device page's Devices crumb", deviceListCrumbHref(OTHER, ORG), 'devices'],
    ["the site record's tickets", orgTickets(ORG, 'partner'), 'tickets'],
    ['Autopay', entityHref('org', ORG, 'billing'), 'billing'],
    ['a trust request or reminder', `/organizations/${ORG}#trust`, 'trust'],
    ['the portal preview: documents', `/organizations/${ORG}#documents`, 'documents'],
    ['the portal preview: service', `/organizations/${ORG}#service`, 'service'],
    ["a device's contact, the start form and billing settings", `/organizations/${ORG}#contacts`, 'contacts'],
    ["the organization settings' old Contracts tab", `/organizations/${ORG}#billing`, 'billing'],
    ["a contact's verification", `/organizations/${ORG}#contacts/${CONTACT}/verification`, 'contacts'],
    ['a filtered Devices tab', `/organizations/${ORG}#devices&devices.page=2&devices.class=agent`, 'devices'],
    // The palette offers every tab of an organization it finds.
    ...ORG_RECORD_TABS.map((tab): [string, string, OrgRecordTab] => [`the palette: ${tab}`, `/organizations/${ORG}#${tab}`, tab]),
  ])('%s', async (_name, href, tab) => {
    arrive(href);
    await onlyPanel(tab);
    expect(window.location.hash).toBe(new URL(href!, 'http://localhost').hash);
  });
});

describe('tabs', () => {
  const gated = ORG_RECORD_TABS.filter((tab) => TAB_PERMISSION[tab].length > 0);

  it.each(gated.flatMap((tab) => TAB_PERMISSION[tab].map((g): [OrgRecordTab, string, Grant] => [tab, `${g.resource}:${g.action}`, g])))(
    '%s opens with %s alone',
    async (tab, _name, grant) => {
      perms.current = [grant];
      arrive(`/organizations/${ORG}#${tab}`);
      await onlyPanel(tab);
    },
  );

  it.each(gated)('%s without a grant is absent, its panel is never mounted, and the hash becomes Overview in place', async (tab) => {
    perms.current = [];
    const entries = window.history.length;
    const view = arrive(`/organizations/${ORG}#${tab}`);
    await onlyPanel('overview');
    expect(new Set(mounts)).toEqual(new Set(['overview']));
    expect(view.container.querySelector(`#tab-${tab}`)).toBeNull();
    expect(window.location.hash).toBe('#overview');
    expect(window.history.length).toBe(entries);
  });

  it('leaves the hash alone until the permissions are known, then opens the tab it names', async () => {
    perms.current = undefined;
    const view = arrive(`/organizations/${ORG}#devices`);
    await onlyPanel('overview');
    expect(window.location.hash).toBe('#devices');
    perms.current = [{ resource: 'devices', action: 'read' }];
    view.rerender(<OrganizationRecordPage orgId={ORG} />);
    await onlyPanel('devices');
  });

  it.each([
    ['off', 'tickets', 'overview'],
    ['off', 'billing', 'overview'],
    ['external', 'tickets', 'tickets'],
    ['external', 'billing', 'overview'],
    ['off', 'service', 'service'],
  ] as const)('in service mode %s, #%s opens %s', async (mode, asked, opened) => {
    useOrgStore.setState({ serviceManagementMode: mode } as never);
    arrive(`/organizations/${ORG}#${asked}`);
    await onlyPanel(opened);
  });

  it("a tab switch is a history entry and keeps the Devices tab's filter", async () => {
    arrive(`/organizations/${ORG}#devices&devices.class=agent`);
    await onlyPanel('devices');
    const entries = window.history.length;
    fireEvent.keyDown(document.getElementById('tab-devices')!, { key: 'Home' });
    fireEvent.click(document.getElementById('tab-overview') ?? screen.getByRole('menuitem', { name: 'Overview' }));
    await onlyPanel('overview');
    expect(window.location.hash).toBe('#overview&devices.class=agent');
    expect(window.history.length).toBe(entries + 1);
  });
});

describe('what the record read answered', () => {
  const answer = (status: number, body: unknown = { error: 'The server said so' }) =>
    serve((path) => (path === recordPath ? json(body, status) : undefined));

  it('a 403 shows access denied and asks no second question, and Retry reads the record again', async () => {
    answer(403);
    arrive(`/organizations/${ORG}`);
    const state = await screen.findByTestId('org-record-forbidden');
    expect(state).toHaveTextContent('You do not have access to this organization');
    expect(screen.queryByTestId('org-record-error-action')).toBeNull();
    expect(screen.getByTestId('org-record-forbidden-action')).toHaveAttribute('href', '/organizations');
    expect(vi.mocked(fetchWithAuth).mock.calls.map(([url]) => url)).toEqual([recordPath]);
    serve();
    fireEvent.click(screen.getByTestId('org-record-forbidden-retry'));
    expect(await screen.findByTestId('org-record-header')).toHaveTextContent('Acme Dental');
  });

  it('a 500 shows the server message, and Retry reads the record again', async () => {
    answer(500);
    arrive(`/organizations/${ORG}`);
    expect(await screen.findByTestId('org-record-error')).toHaveTextContent('Could not load this organization');
    expect(screen.getByTestId('org-record-error')).toHaveTextContent('The server said so');
    serve();
    fireEvent.click(screen.getByTestId('org-record-error-action'));
    expect(await screen.findByTestId('org-record-header')).toHaveTextContent('Acme Dental');
  });

  it('a 400 shows no Retry, but the way to the list', async () => {
    answer(400);
    arrive(`/organizations/${ORG}`);
    expect(await screen.findByTestId('org-record-error-home')).toHaveAttribute('href', '/organizations');
    expect(screen.queryByTestId('org-record-error-action')).toBeNull();
  });

  const suspended = { id: ORG, partnerId: 'p1', name: 'Acme Dental', status: 'suspended', createdAt: '2026-01-05T00:00:00.000Z' };

  it('a 404 for a suspended organization shows its card, with its name as heading, in place of not found', async () => {
    useOrgStore.setState({ organizations: [suspended] } as never);
    answer(404);
    arrive(`/organizations/${ORG}`);
    const card = await screen.findByTestId('org-record-lifecycle');
    expect(within(card).getByRole('heading', { name: 'Acme Dental' })).toBeInTheDocument();
    expect(card).toHaveTextContent('Added on');
    expect(within(card).getByRole('link', { name: 'Back to organizations' })).toHaveAttribute('href', '/organizations');
    expect(screen.queryByTestId('org-record-not-found')).toBeNull();
    // The cached row is enough: the history is not asked first whether it can be read.
    expect(readsOf('/reports?limit=1')).toHaveLength(0);
  });

  it('the card takes the name when the organization list arrives after it', async () => {
    answer(404);
    arrive(`/organizations/${ORG}`);
    expect(await screen.findByRole('heading', { name: 'Inactive organization' })).toBeInTheDocument();
    act(() => useOrgStore.setState({ organizations: [suspended] } as never));
    expect(screen.getByRole('heading', { name: 'Acme Dental' })).toBeInTheDocument();
  });

  it('keeps its name when the list is read again without it', async () => {
    useOrgStore.setState({ organizations: [suspended] } as never);
    answer(404);
    arrive(`/organizations/${ORG}`);
    await screen.findByRole('heading', { name: 'Acme Dental' });
    act(() => useOrgStore.setState({ organizations: [] } as never));
    expect(screen.getByRole('heading', { name: 'Acme Dental' })).toBeInTheDocument();
  });

  it('a 404 with nothing to say about it shows not found and the way to the list', async () => {
    serve((path) => (path === recordPath ? json({}, 404) : path === '/reports?limit=1' ? json({}, 403) : undefined));
    arrive(`/organizations/${ORG}`);
    expect(await screen.findByTestId('org-record-not-found')).toHaveTextContent('This organization was not found');
    expect(screen.getByTestId('org-record-not-found-home')).toHaveAttribute('href', '/organizations');
  });
});

describe('the record on screen', () => {
  it('its breadcrumbs lead to the organizations', async () => {
    arrive(`/organizations/${ORG}`);
    await screen.findByTestId('org-record-header');
    const trail = screen.getByRole('navigation', { name: /breadcrumb/i });
    expect(within(trail).getByRole('link', { name: 'Organizations' })).toHaveAttribute('href', '/organizations');
    expect(trail).toHaveTextContent('Acme Dental');
  });

  it("another organization's record never shows the previous one's contact", async () => {
    const view = arrive(`/organizations/${ORG}`);
    expect(await screen.findByTestId('org-record-primary-contact')).toHaveTextContent('Dana Reed');
    let answerSummary!: (res: Response) => void;
    serve((path) => {
      if (path === `/orgs/organizations/${OTHER}`) return json({ ...RECORD, id: OTHER, name: 'Beta Legal' });
      if (path === `/orgs/organizations/${OTHER}/summary`) return new Promise((resolve) => { answerSummary = resolve; });
      return undefined;
    });
    view.rerender(<OrganizationRecordPage orgId={OTHER} />);
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Beta Legal'));
    expect(screen.queryByTestId('org-record-primary-contact')).toBeNull();
    await act(async () => answerSummary(json(summaryOf(OTHER, 'Sam Site'))));
    expect(await screen.findByTestId('org-record-primary-contact')).toHaveTextContent('Sam Site');
  });

  it('Archive asks in its own dialog first; then the record becomes read-only without a skeleton, and the dialog keeps its result', async () => {
    let archived = false;
    serve((path, init) => {
      if (path === `${recordPath}/archive` && init?.method === 'POST') {
        archived = true;
        return json({ status: 'archived', purgeAt: '2027-03-01T00:00:00.000Z' }, 202);
      }
      return archived && path === recordPath ? slowly(json({ ...RECORD, status: 'archived', archived: true })) : undefined;
    });
    arrive(`/organizations/${ORG}`);
    fireEvent.click(await screen.findByTestId('org-record-more'));
    fireEvent.click(screen.getByTestId('org-record-archive'));
    expect(screen.queryByTestId('org-record-confirm-dialog')).toBeNull(); // one question, not two
    expect(readsOf(`${recordPath}/archive`)).toHaveLength(0);
    const sawLoading = await watchFor('org-record-loading', async () => {
      fireEvent.click(await screen.findByTestId('org-archive-submit'));
      expect(await screen.findByTestId('org-record-archived-banner')).toBeInTheDocument();
    });
    expect(sawLoading).toBe(false);
    expect(screen.getByTestId('org-archive-modal')).toBeInTheDocument();
    expect(screen.queryByTestId('org-archive-submit')).toBeNull();
  });

  it('Restore reads the record again in place, and then its summary', async () => {
    let archived = true;
    serve((path, init) => {
      if (path === `${recordPath}/restore` && init?.method === 'POST') {
        archived = false;
        return json({ status: 'active', recreateRequired: [] });
      }
      return path === recordPath ? slowly(json(archived ? { ...RECORD, status: 'archived', archived: true } : RECORD)) : undefined;
    });
    arrive(`/organizations/${ORG}`);
    const restore = await screen.findByTestId('org-record-restore');
    expect(readsOf(`${recordPath}/summary`)).toHaveLength(0);
    const sawLoading = await watchFor('org-record-loading', async () => {
      fireEvent.click(restore);
      expect(await screen.findByTestId('org-record-primary-contact')).toHaveTextContent('Dana Reed');
    });
    expect(sawLoading).toBe(false);
    expect(screen.queryByTestId('org-record-archived-banner')).toBeNull();
  });

  // The open tab read an archived organization, which the server refuses: it has to read again, and the other way round.
  it('the open tab starts afresh when Restore brings the organization back, and only then', async () => {
    let archived = true;
    serve((path, init) => {
      if (path === `${recordPath}/restore` && init?.method === 'POST') {
        archived = false;
        return json({ status: 'active', recreateRequired: [] });
      }
      return archived && path === recordPath ? json({ ...RECORD, status: 'archived', archived: true }) : undefined;
    });
    arrive(`/organizations/${ORG}#tickets`);
    await onlyPanel('tickets');
    expect(mounts).toEqual(['tickets']);
    fireEvent.click(screen.getByTestId('org-record-restore'));
    expect(await screen.findByTestId('org-record-primary-contact')).toBeInTheDocument();
    expect(mounts).toEqual(['tickets', 'tickets']);
    expect(window.location.hash).toBe('#tickets');
  });
});
