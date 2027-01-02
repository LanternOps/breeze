const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@/lib/i18n';
import OrganizationRecordPage from './OrganizationRecordPage';
import { registerOrgIdProvider, useAuthStore, type Permission } from '@/stores/auth';
import { useOrgStore, type Organization } from '@/stores/orgStore';
import { useCustomFieldDefinitionsStore } from '@/stores/customFieldDefinitions';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/shared/Toast')>()),
  showToast,
}));

const RECORD_ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';

const applyOrgSwitchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({
  applyOrgSwitch: applyOrgSwitchMock,
  getOrgSwitchRedirect: () => null,
  stashSwitchToast: () => undefined,
  consumeSwitchToast: () => null,
}));

const navigateToMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo: navigateToMock }));

// The Service tab (#5573 W01) composes the deliverables components, which have
// their own suites; here only the page's wiring (hash → tab → orgFetch prop)
// is under test, so the tab is a stub that records what it was given.
const serviceTabProps = vi.hoisted(() => vi.fn());
vi.mock('./OrgServiceTab', () => ({
  default: (props: { orgId: string; orgFetch: unknown }) => {
    serviceTabProps(props);
    return <div data-testid="org-service-tab" />;
  },
}));

// The header's Link-to-Wisp button reads the Wisp flag off /orgs/partners/me,
// which would add a request this suite's exact-request assertions do not
// expect; the button has its own suite, and OrgRecordHeader.test.tsx asserts
// it is mounted.
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));

const trustTabProps = vi.hoisted(() => vi.fn());
vi.mock('@/components/trustCenter/TrustCenterTab', () => ({
  default: (props: { orgId: string; orgFetch: unknown }) => {
    trustTabProps(props);
    return <div data-testid="org-trust-tab" />;
  },
}));

// OverflowTabs (the tab strip this page renders into) measures button widths
// via `offsetWidth` against the container's `clientWidth`; jsdom always
// reports 0 for both, which its own computeVisible() collapses to "only the
// active tab fits" — every other tab lands unrendered behind a closed "More"
// menu (see OverflowTabs.test.tsx and NetworkDeviceDetailPage.test.tsx for the
// same stub). This page doesn't pass OverflowTabs a `testIdPrefix`, so there
// is no way to reach a specific tab except by its accessible role/name —
// stubbing a roomy layout for the whole file is what makes that possible.
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

function stubWideLayout() {
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 60 });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 2000 });
}

function restoreLayout() {
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', originalOffsetWidth);
  if (originalClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
}

// A partner JWT: `{"scope":"partner","orgId":null,"partnerId":"p1"}`.
const PARTNER_TOKEN = `h.${btoa(JSON.stringify({ scope: 'partner', partnerId: 'p1' }))}.s`;
const ORG_TOKEN = `h.${btoa(JSON.stringify({ scope: 'organization', orgId: RECORD_ORG }))}.s`;

const ADMIN_PERMISSIONS = [{ resource: '*', action: '*' }] as Permission[];

function seedAuth(token: string, permissions: Permission[] = ADMIN_PERMISSIONS, canManagePartnerWide?: boolean) {
  useAuthStore.setState({
    tokens: { accessToken: token, expiresAt: Date.now() + 60_000 } as never,
    user: { id: 'u1', email: 'u@example.com', permissions, canManagePartnerWide } as never,
    isAuthenticated: true,
  });
}

/** The switcher parked on ANOTHER org — the condition the record must survive. */
function seedStore(orgs: Partial<Organization>[], currentOrgId: string | null) {
  useOrgStore.setState({
    currentOrgId,
    allOrgs: currentOrgId === null,
    organizationsLoaded: true,
    organizations: orgs.map((o) => ({
      id: o.id ?? RECORD_ORG,
      partnerId: 'p1',
      name: o.name ?? 'Acme',
      status: (o.status ?? 'active') as Organization['status'],
      createdAt: o.createdAt ?? '2026-01-05T00:00:00.000Z',
    })),
  } as never);
}

const ORG_BODY = {
  id: RECORD_ORG,
  name: 'Acme Dental',
  status: 'active',
  type: 'customer',
  createdAt: '2026-01-05T00:00:00.000Z',
};

const SUMMARY_BODY = {
  orgId: RECORD_ORG,
  devices: { total: 12, online: 9, offline: 3 },
  alerts: { open: 4, critical: 1, high: 2 },
  sites: { count: 2 },
  contacts: {
    count: 3,
    primary: { id: 'c1', name: 'Dana Reed', email: 'dana@acme.test', phone: null },
  },
  lastActivityAt: '2026-09-05T10:00:00.000Z',
};

let fetchSpy: ReturnType<typeof vi.spyOn>;
const requestedUrls: string[] = [];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Routes by path suffix so the assertion on the URL's org stays meaningful. */
function routeFetch(handlers: Record<string, () => Response>) {
  fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    for (const [fragment, make] of Object.entries(handlers)) {
      if (url.includes(fragment)) return make();
    }
    return json({ data: [] });
  });
}

beforeEach(() => {
  requestedUrls.length = 0;
  showToast.mockReset();
  applyOrgSwitchMock.mockReset();
  navigateToMock.mockReset();
  window.location.hash = '';
  registerOrgIdProvider(() => useOrgStore.getState().currentOrgId);
  fetchSpy = vi.spyOn(globalThis, 'fetch');
  seedAuth(PARTNER_TOKEN);
  seedStore([{ id: RECORD_ORG, name: 'Acme Dental' }, { id: OTHER_ORG, name: 'Beta Legal' }], OTHER_ORG);
  stubWideLayout();
});

afterEach(() => {
  vi.restoreAllMocks();
  registerOrgIdProvider(() => null);
  window.location.hash = '';
  restoreLayout();
});

describe('OrganizationRecordPage — happy path', () => {
  beforeEach(() => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
  });

  it('renders the header from the record org, not the org the switcher points at', async () => {
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-header')).toBeTruthy());
    expect(screen.getByTestId('org-record-header').textContent).toContain('Acme Dental');
    expect(screen.getByTestId('org-record-status')).toBeTruthy();
    expect(setPageContext).toHaveBeenCalledWith(expect.objectContaining({ type: 'record', kind: 'organization', id: RECORD_ORG, orgId: RECORD_ORG, label: 'Acme Dental' }));
  });

  it('pins EVERY request to the record org while the store points at another org', async () => {
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-overview-tab')).toBeTruthy());
    await waitFor(() => expect(requestedUrls.length).toBeGreaterThanOrEqual(4));

    expect(useOrgStore.getState().currentOrgId).toBe(OTHER_ORG);
    for (const url of requestedUrls) {
      expect(url, `request leaked the switcher org: ${url}`).not.toContain(OTHER_ORG);
    }
    // The two feed reads are the ones ambient injection would have widened.
    const feeds = requestedUrls.filter((u) => u.includes('/audit-logs') || u.includes('/alerts'));
    expect(feeds.length).toBeGreaterThanOrEqual(2);
    for (const url of feeds) expect(url).toContain(`orgId=${RECORD_ORG}`);
  });

  it('names the mismatched workspace in a chip so the two org names cannot be confused', async () => {
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-scope-chip')).toBeTruthy());
    expect(screen.getByTestId('org-record-scope-chip').textContent).toContain('Beta Legal');
  });

  it('shows no scope chip when the switcher already points at this org', async () => {
    seedStore([{ id: RECORD_ORG, name: 'Acme Dental' }], RECORD_ORG);
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-header')).toBeTruthy());
    expect(screen.queryByTestId('org-record-scope-chip')).toBeNull();
  });

  it('renders overview stats only for the summary sections the caller can read', async () => {
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-devices')).toBeTruthy());
    expect(screen.getByTestId('org-overview-stat-alerts')).toBeTruthy();
    // The summary omitted tickets/invoices — a 0 stat there would be a lie.
    expect(screen.queryByTestId('org-overview-stat-tickets')).toBeNull();
    expect(screen.queryByTestId('org-overview-stat-invoices')).toBeNull();
  });

  it('links the Devices stat to the Devices tab, and following it opens that tab (#9020)', async () => {
    const user = userEvent.setup();
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-devices')).toBeTruthy());
    const stat = screen.getByTestId('org-overview-stat-devices-link');
    expect(stat.tagName).toBe('A');
    expect(stat).toHaveAttribute('href', '#devices');
    await user.click(stat);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Devices' })).toHaveAttribute('aria-selected', 'true'));
  });

  it('opens the Tickets tab named in the URL hash, pinned to the record org', async () => {
    window.location.hash = '#tickets';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-tickets-tab')).toBeTruthy());
    expect(screen.queryByTestId('org-overview-tab')).toBeNull();
    await waitFor(() => expect(requestedUrls.some((u) => u.includes('/tickets?') && u.includes(`orgId=${RECORD_ORG}`))).toBe(true));
  });

  it('opens the Contracts & Billing tab named in the URL hash', async () => {
    window.location.hash = '#billing';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-billing-tab')).toBeTruthy());
    expect(screen.queryByTestId('org-overview-tab')).toBeNull();
  });

  it('opens the Service tab named in the URL hash and hands it the record orgFetch', async () => {
    window.location.hash = '#service';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-service-tab')).toBeTruthy());
    expect(screen.queryByTestId('org-overview-tab')).toBeNull();
    const props = serviceTabProps.mock.calls.at(-1)?.[0] as { orgId: string; orgFetch: unknown };
    expect(props.orgId).toBe(RECORD_ORG);
    expect(typeof props.orgFetch).toBe('function');
  });

  it('opens the Trust Center tab named in the URL hash and hands it the record orgFetch', async () => {
    window.location.hash = '#trust';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-trust-tab')).toBeTruthy());
    const props = trustTabProps.mock.calls.at(-1)?.[0] as { orgId: string; orgFetch: unknown };
    expect(props.orgId).toBe(RECORD_ORG);
    expect(typeof props.orgFetch).toBe('function');
  });

  it('#contacts renders ContactsCard scoped to the record org', async () => {
    window.location.hash = '#contacts';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-contacts-card')).toBeTruthy());
    await waitFor(() => expect(requestedUrls.some((u) => u.includes(`/orgs/organizations/${RECORD_ORG}/contacts`))).toBe(true));
  });

  // #9954: the header's primary contact comes from the summary, read once on
  // load. A contact written on the Contacts tab must reach it without a reload.
  it('refreshes the header primary contact after a contact is added on the Contacts tab', async () => {
    let contactAdded = false;
    const NEW_PRIMARY = { id: 'c9', name: 'Olga Orglevel', email: 'olga@acme.test', phone: null };
    const pathOf = (url: string) => new URL(url, 'http://localhost').pathname;
    const isRecordRead = (url: string) => pathOf(url).endsWith(`/orgs/organizations/${RECORD_ORG}`);
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/summary')) {
        return json({
          ...SUMMARY_BODY,
          contacts: { count: contactAdded ? 4 : 3, primary: contactAdded ? NEW_PRIMARY : SUMMARY_BODY.contacts.primary },
        });
      }
      if (url.includes(`/orgs/organizations/${RECORD_ORG}/contacts`) && init?.method === 'POST') {
        contactAdded = true;
        return json({ id: 'c9' }, 201);
      }
      if (isRecordRead(url)) return json(ORG_BODY);
      return json({ data: [] });
    });
    window.location.hash = '#contacts';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-primary-contact').textContent).toContain('Dana Reed'));
    await waitFor(() => expect(screen.getByTestId('org-contacts-add-button')).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId('org-contacts-add-button'));
    await user.type(screen.getByTestId('contact-form-name-input'), 'Olga Orglevel');
    await user.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() => expect(screen.getByTestId('org-record-primary-contact').textContent).toContain('Olga Orglevel'));
    // Only the summary is re-read: the record itself is not reloaded (no loading flash).
    expect(requestedUrls.filter((u) => u.includes('/summary'))).toHaveLength(2);
    expect(requestedUrls.filter(isRecordRead)).toHaveLength(1);
  });

  it('keeps the last good header, and says so in the console, when the refresh after a contact change fails', async () => {
    let contactAdded = false;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchSpy.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/summary')) return contactAdded ? json({ error: 'boom' }, 500) : json(SUMMARY_BODY);
      if (url.includes(`/orgs/organizations/${RECORD_ORG}/contacts`) && init?.method === 'POST') {
        contactAdded = true;
        return json({ id: 'c9' }, 201);
      }
      if (new URL(url, 'http://localhost').pathname.endsWith(`/orgs/organizations/${RECORD_ORG}`)) return json(ORG_BODY);
      return json({ data: [] });
    });
    window.location.hash = '#contacts';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-primary-contact').textContent).toContain('Dana Reed'));
    await waitFor(() => expect(screen.getByTestId('org-contacts-add-button')).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId('org-contacts-add-button'));
    await user.type(screen.getByTestId('contact-form-name-input'), 'Olga Orglevel');
    await user.click(screen.getByTestId('contact-form-submit'));

    await waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(`summary refresh after a contact or site change failed for org ${RECORD_ORG}`)),
    );
    expect(screen.getByTestId('org-record-primary-contact').textContent).toContain('Dana Reed');
    errorSpy.mockRestore();
  });

  it('on every tab the header says that the sites and the primary contact could not be loaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    routeFetch({
      '/summary': () => new Response('<!doctype html>', { status: 200 }),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    window.location.hash = '#devices';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    expect(await screen.findByTestId('org-record-sites-failed')).toHaveTextContent('Could not be loaded');
    expect(screen.getByTestId('org-record-primary-contact-failed')).toHaveTextContent('Could not be loaded');
  });

  it('#sites renders OrgSitesTab, pinned to the record org via orgIdOverride', async () => {
    window.location.hash = '#sites';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-sites-tab')).toBeTruthy());
    await waitFor(() => expect(requestedUrls.some((u) => u.includes(`orgId=${RECORD_ORG}`) && u.includes('/orgs/sites'))).toBe(true));
    // No request in this tab ever carries the switcher's org.
    for (const url of requestedUrls) expect(url).not.toContain(OTHER_ORG);
  });

  it('#devices renders OrgDevicesTab, pinned to the record org', async () => {
    // A cache filled by an earlier test would leave nothing to read.
    useCustomFieldDefinitionsStore.setState({ definitions: [], status: 'idle', byOrg: {} });
    window.location.hash = '#devices';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-devices-tab')).toBeTruthy());
    // The shared device list (#13852 W3a4) pins the record org in its query scope.
    const queryScopes = () =>
      (fetchSpy.mock.calls as Array<[RequestInfo | URL, RequestInit | undefined]>)
        .filter(([input]) => String(input).includes('/devices/query'))
        .map(([, init]) => JSON.parse(String(init?.body ?? '{}')).scope);
    await waitFor(() => expect(queryScopes().length).toBeGreaterThan(0));
    for (const scope of queryScopes()) expect(scope).toEqual({ orgIds: [RECORD_ORG] });
    // The filter toolbar's option lists (custom fields, device groups, saved
    // filters) are read in the record's org too (#14214).
    const TOOLBAR_OPTION_READS = ['/custom-fields?', '/device-groups?', '/filters?'];
    await waitFor(() => {
      for (const path of TOOLBAR_OPTION_READS) {
        expect(requestedUrls.some((url) => url.includes(path) && url.includes(`orgId=${RECORD_ORG}`)), path).toBe(true);
      }
    });
    // The Devices page's pickers and dialogs read in the record's org too (#14310).
    await waitFor(() => {
      for (const path of ['/orgs/sites?', '/device-groups?ownerScope=all', '/agent-versions/effective?']) {
        expect(requestedUrls.some((url) => url.includes(path) && url.includes(`orgId=${RECORD_ORG}`)), path).toBe(true);
      }
    });
    // No read in this tab carries the switcher's org, but the workspace's
    // feature settings, which the app shell reads in it on every page.
    const WORKSPACE_READS = ['/api/v1/config?', '/api/v1/config/preview-features?'];
    expect(
      requestedUrls.filter((url) => url.includes(OTHER_ORG) && !WORKSPACE_READS.some((path) => url.startsWith(path))),
    ).toEqual([]);
  });

  it('#activity renders OrgActivityTab, pinned to the record org', async () => {
    window.location.hash = '#activity';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-activity-tab')).toBeTruthy());
    await waitFor(() =>
      expect(requestedUrls.some((u) => u.includes('/audit-logs') && u.includes(`orgId=${RECORD_ORG}`))).toBe(true),
    );
    for (const url of requestedUrls) expect(url).not.toContain(OTHER_ORG);
  });

  it('renders the active tab content in the tabpanel its tab points at (#9021)', async () => {
    window.location.hash = '#activity';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    const content = await screen.findByTestId('org-activity-tab');
    const panel = content.closest('[role="tabpanel"]');
    expect(panel).not.toBeNull();
    expect(panel!.id).toBe('tab-activity-panel');
    expect(panel!.getAttribute('aria-labelledby')).toBe('tab-activity');
    const tab = document.getElementById('tab-activity');
    expect(tab?.getAttribute('aria-controls')).toBe('tab-activity-panel');
  });

  // #9019: the switch used to hand the tech the dashboard, losing the record.
  it('switches the context and STAYS on this record (same tab) from Work in this organization', async () => {
    const user = userEvent.setup();
    window.history.replaceState(null, '', `/organizations/${RECORD_ORG}#sites`);
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-work-here')).toBeTruthy());
    await user.click(screen.getByTestId('org-record-work-here'));
    expect(applyOrgSwitchMock).toHaveBeenCalledWith(
      RECORD_ORG,
      'Switched to Acme Dental',
      // The list of the tab adds its own keys after the tab.
      expect.stringMatching(new RegExp(`^/organizations/${RECORD_ORG}#sites(&sites\\.|$)`)),
    );
    expect(applyOrgSwitchMock).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), '/');
    expect(navigateToMock).not.toHaveBeenCalled();
    window.history.replaceState(null, '', '/');
  });

  it('shows "Working here" instead of the button once the switcher points at this org', async () => {
    seedStore([{ id: RECORD_ORG, name: 'Acme Dental' }], RECORD_ORG);
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-working-here')).toBeTruthy());
    expect(screen.queryByTestId('org-record-work-here')).toBeNull();
  });

  it('swaps the button for "Working here" in place when the switch lands (no remount needed)', async () => {
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-scope-chip')).toBeTruthy());
    // What applyOrgSwitch's selectOrganization does to the store.
    act(() => useOrgStore.setState({ currentOrgId: RECORD_ORG, allOrgs: false } as never));
    await waitFor(() => expect(screen.getByTestId('org-record-working-here')).toBeTruthy());
    expect(screen.queryByTestId('org-record-scope-chip')).toBeNull();
    expect(screen.queryByTestId('org-record-work-here')).toBeNull();
  });
});

describe('OrganizationRecordPage — billing address country (#9024)', () => {
  it("drops the billing country from the header when it is the partner's own", async () => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      '/orgs/partners/me': () => json({ id: 'p1', billingAddressCountry: 'US' }),
      [`/orgs/organizations/${RECORD_ORG}`]: () =>
        json({ ...ORG_BODY, billingAddressCity: 'Springfield', billingAddressCountry: 'US' }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(requestedUrls.some((u) => u.includes('/orgs/partners/me'))).toBe(true));
    await waitFor(() => expect(screen.getByTestId('org-record-billing-address').textContent).not.toContain('US'));
    expect(screen.getByTestId('org-record-billing-address').textContent).toContain('Springfield');
  });

  it('keeps the full address (and says why in the console) when the partner read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      '/orgs/partners/me': () => json({ error: 'boom' }, 500),
      [`/orgs/organizations/${RECORD_ORG}`]: () =>
        json({ ...ORG_BODY, billingAddressCity: 'Springfield', billingAddressCountry: 'US' }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() =>
      expect(warn.mock.calls.some(([msg]) => String(msg).includes('partner country unavailable'))).toBe(true),
    );
    expect(screen.getByTestId('org-record-billing-address').textContent).toContain('Springfield · US');
  });

  it('never asks a system-scope session for /orgs/partners/me (the route is partner-only)', async () => {
    seedAuth(`h.${btoa(JSON.stringify({ scope: 'system' }))}.s`);
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () =>
        json({ ...ORG_BODY, billingAddressCity: 'Springfield', billingAddressCountry: 'US' }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-billing-address')).toBeTruthy());
    expect(screen.getByTestId('org-record-billing-address').textContent).toContain('US');
    expect(requestedUrls.some((u) => u.includes('/orgs/partners/me'))).toBe(false);
  });

  it('does not ask for the partner at all when the org has no billing country', async () => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ ...ORG_BODY, billingAddressCity: 'Springfield' }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-billing-address')).toBeTruthy());
    expect(requestedUrls.some((u) => u.includes('/orgs/partners/me'))).toBe(false);
  });
});

describe('OrganizationRecordPage — archive (#8371)', () => {
  it('refreshes the global org store after archiving so the header switcher drops the org', async () => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      '/archive': () => json({ status: 'offboarding', purgeAt: null }, 202),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    const storeFetch = vi.spyOn(useOrgStore.getState(), 'fetchOrganizations').mockResolvedValue(undefined);
    useOrgStore.setState({ fetchOrganizations: storeFetch });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await userEvent.click(await screen.findByTestId('org-record-more'));
    await userEvent.click(await screen.findByTestId('org-record-archive'));
    storeFetch.mockClear();
    await userEvent.click(await screen.findByTestId('org-archive-submit'));
    await waitFor(() => expect(storeFetch).toHaveBeenCalledTimes(1));
  });
});

describe('OrganizationRecordPage — merge and restore', () => {
  it('refreshes the global org store after a merge so the header switcher drops the organization that is gone', async () => {
    let merged = false;
    routeFetch({
      '/merge-preview': () => json({ tables: [], totalMovableRows: 0, verdict: 'ok', warnings: [], blockers: [] }),
      '/merge-runs/': () => json({ state: 'completed', result: { tables: {}, warnings: [], mergeEventId: 'm1' } }),
      [`/${RECORD_ORG}/merge`]: () => {
        merged = true;
        return json({ jobId: 'job-1' }, 202);
      },
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    const storeFetch = vi.fn().mockResolvedValue(undefined);
    useOrgStore.setState({ fetchOrganizations: storeFetch });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await userEvent.click(await screen.findByTestId('org-record-more'));
    await userEvent.click(await screen.findByTestId('org-record-merge'));
    await userEvent.selectOptions(await screen.findByTestId('org-merge-survivor-select'), OTHER_ORG);
    await userEvent.type(await screen.findByTestId('org-merge-confirm-input'), ORG_BODY.name);
    storeFetch.mockClear();
    await userEvent.click(screen.getByTestId('org-merge-submit'));
    await screen.findByTestId('org-merge-done');
    expect(merged).toBe(true);
    await waitFor(() => expect(storeFetch).toHaveBeenCalledTimes(1));
    // The header showed another organization, which stays.
    expect(useOrgStore.getState().currentOrgId).toBe(OTHER_ORG);
  });

  it('selects the organization it was merged into when the header showed the one that is gone', async () => {
    // Without that, the store takes the first organization of its new list: another customer.
    seedStore([{ id: 'c0000000-0000-4000-8000-000000000000', name: 'Aardvark' }, { id: RECORD_ORG, name: 'Acme Dental' }, { id: OTHER_ORG, name: 'Beta Legal' }], RECORD_ORG);
    let atRefresh: unknown;
    useOrgStore.setState({
      fetchOrganizations: async () => { atRefresh = { ...useOrgStore.getState() }; },
    });
    routeFetch({
      '/merge-preview': () => json({ tables: [], totalMovableRows: 0, verdict: 'ok', warnings: [], blockers: [] }),
      '/merge-runs/': () => json({ state: 'completed', result: { tables: {}, warnings: [], mergeEventId: 'm1' } }),
      [`/${RECORD_ORG}/merge`]: () => json({ jobId: 'job-1' }, 202),
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await userEvent.click(await screen.findByTestId('org-record-more'));
    await userEvent.click(await screen.findByTestId('org-record-merge'));
    await userEvent.selectOptions(await screen.findByTestId('org-merge-survivor-select'), OTHER_ORG);
    await userEvent.type(await screen.findByTestId('org-merge-confirm-input'), ORG_BODY.name);
    atRefresh = undefined;
    await userEvent.click(screen.getByTestId('org-merge-submit'));
    await screen.findByTestId('org-merge-done');
    await waitFor(() => expect(atRefresh).toMatchObject({ currentOrgId: OTHER_ORG, allOrgs: false }));
  });

  const archivedWith = (restore: () => Response) =>
    routeFetch({
      '/restore': restore,
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ ...ORG_BODY, status: 'archived', archived: true }),
    });

  it('says after Restore what still has to be done, as the list does, and sends one request for two presses', async () => {
    archivedWith(() => json({ status: 'active', recreateRequired: ['Agents that completed the archive uninstall must be re-enrolled.'] }));
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    const button = await screen.findByTestId('org-record-restore');
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success',
      message: "Acme Dental restored — status: Active. Before it's fully usable again: Agents that completed the archive uninstall must be re-enrolled.",
    })));
    expect(requestedUrls.filter((u) => u.includes('/restore'))).toHaveLength(1);
  });

  it('says after Restore that an organization came back as suspended', async () => {
    archivedWith(() => json({ status: 'suspended', recreateRequired: [] }));
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await userEvent.click(await screen.findByTestId('org-record-restore'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: 'Acme Dental restored — status: Suspended. It was suspended before being archived, so it has been restored as suspended — resolve that before it resumes normal access.',
    })));
  });

  it.each([
    ['its permanent deletion has started', { error: 'Organization is already purging and can no longer be restored' }, 410, /^This organization is already being permanently deleted/],
    ['the sign-in has no second factor', { error: 'MFA required', code: 'MFA_REQUIRED' }, 403, /^Restoring organizations requires multi-factor/],
  ])('gives the reason of the list when Restore is refused because %s', async (_name, body, status, message) => {
    archivedWith(() => json(body, status));
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await userEvent.click(await screen.findByTestId('org-record-restore'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: expect.stringMatching(message) })));
  });

  it('says that the result of a restore without an answer is not known, and reads the record again', async () => {
    archivedWith(() => { throw new TypeError('Failed to fetch'); });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    const button = await screen.findByTestId('org-record-restore');
    const reads = () => requestedUrls.filter((u) => new URL(u, 'http://localhost').pathname.endsWith(`/orgs/organizations/${RECORD_ORG}`)).length;
    const before = reads();
    const storeFetch = vi.fn().mockResolvedValue(undefined);
    useOrgStore.setState({ fetchOrganizations: storeFetch });
    await userEvent.click(button);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('not known') })));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    // It may have worked, and then the switcher lists the organization again.
    await waitFor(() => expect(storeFetch).toHaveBeenCalledTimes(1));
    expect(requestedUrls.filter((u) => u.includes('/restore'))).toHaveLength(1);
  });
});

describe('OrganizationRecordPage — lifecycle states', () => {
  it('refuses the page for an org-scoped sign-in instead of firing a request that 403s', async () => {
    seedAuth(ORG_TOKEN);
    routeFetch({});
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-unavailable')).toBeTruthy());
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('names a suspended org from the cached list row when its record 404s', async () => {
    seedStore(
      [{ id: RECORD_ORG, name: 'Acme Dental', status: 'suspended' }, { id: OTHER_ORG, name: 'Beta Legal' }],
      OTHER_ORG,
    );
    routeFetch({ [`/orgs/organizations/${RECORD_ORG}`]: () => json({ error: 'Organization not found' }, 404) });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-lifecycle')).toBeTruthy());
    expect(screen.getByTestId('org-record-lifecycle').textContent).toContain('Acme Dental');
    expect(screen.queryByTestId('org-record-not-found')).toBeNull();
  });

  it('falls back to not-found when a 404 has no matching lifecycle row and no report-history reach', async () => {
    seedStore([{ id: OTHER_ORG, name: 'Beta Legal' }], OTHER_ORG);
    routeFetch({
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ error: 'Organization not found' }, 404),
      '/reports?': () => json({ error: 'Access to this organization denied' }, 403),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-not-found')).toBeTruthy());
  });

  // #6850: a suspended (or churned) org is excluded from `GET
  // /orgs/organizations` for partner scope BY DESIGN (computeAccessibleOrgIds
  // only admits active/trial), so the org store never holds its row after a
  // fresh page load — unlike this suite's other suspended-org test above,
  // which seeds the store to stand in for a same-session cache hit. A reload
  // starts with an empty store, and the record GET still 404s (the org is
  // genuinely outside accessibleOrgIds), so the page must fall back to the
  // report-history reach itself (#6771's already-granted read) rather than
  // silently landing on "Organization not found".
  it('renders read-only report history for a suspended org with no cached store row (#6850)', async () => {
    seedStore([{ id: OTHER_ORG, name: 'Beta Legal' }], OTHER_ORG);
    routeFetch({
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ error: 'Organization not found' }, 404),
      '/reports?': () => json({ data: [] }),
      '/reports/runs?': () => json({ data: [] }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-lifecycle')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('org-report-history')).toBeTruthy());
    expect(screen.queryByTestId('org-record-not-found')).toBeNull();
  });

  it('shows a friendly label, not the raw org UUID, for a suspended org with no cached store row (sweep F6)', async () => {
    seedStore([{ id: OTHER_ORG, name: 'Beta Legal' }], OTHER_ORG);
    routeFetch({
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ error: 'Organization not found' }, 404),
      '/reports?': () => json({ data: [] }),
      '/reports/runs?': () => json({ data: [] }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    const card = await screen.findByTestId('org-record-lifecycle');
    expect(card.textContent).not.toContain(RECORD_ORG);
  });

  it('renders read-only report history for a suspended org whose record 404s (#6771)', async () => {
    seedStore(
      [{ id: RECORD_ORG, name: 'Acme Dental', status: 'suspended' }, { id: OTHER_ORG, name: 'Beta Legal' }],
      OTHER_ORG,
    );
    routeFetch({ [`/orgs/organizations/${RECORD_ORG}`]: () => json({ error: 'Organization not found' }, 404) });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-lifecycle')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('org-report-history')).toBeTruthy());
  });

  it('renders an archived org read-only: banner, no Work in this organization, no lifecycle menu', async () => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ ...ORG_BODY, status: 'archived', archived: true }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-archived-banner')).toBeTruthy());
    expect(screen.queryByTestId('org-record-work-here')).toBeNull();
    expect(screen.queryByTestId('org-record-more')).toBeNull();
    expect(screen.getByTestId('org-record-restore')).toBeTruthy();
  });

  it('renders read-only report history for an archived org (#6771)', async () => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ ...ORG_BODY, status: 'archived', archived: true }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-archived-banner')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('org-report-history')).toBeTruthy());
  });

  it('shows one read-only overview notice for an archived org instead of the summary/alerts/activity error panels (sweep B3)', async () => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY, 404),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json({ ...ORG_BODY, status: 'archived', archived: true }),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-archived-banner')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('org-overview-archived-notice')).toBeTruthy());
    expect(screen.queryByTestId('org-overview-summary-error')).toBeNull();
    expect(screen.queryByTestId('org-overview-critical-alerts-failed')).toBeNull();
    expect(screen.queryByTestId('org-overview-activity-failed')).toBeNull();
    // The feed requests never fire for an archived org — they 404 by design.
    expect(requestedUrls.some((u) => u.includes('/audit-logs'))).toBe(false);
    expect(requestedUrls.some((u) => u.includes('/alerts?'))).toBe(false);
    // sweep F6: the archived overview never needed the summary either — the
    // page should not even issue the request that 404s.
    expect(requestedUrls.some((u) => u.includes('/summary'))).toBe(false);
  });

  it('does not render report history for an active org (#6771)', async () => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-header')).toBeTruthy());
    expect(screen.queryByTestId('org-report-history')).toBeNull();
  });

  it('surfaces a retryable error card when the record GET fails outright', async () => {
    routeFetch({ [`/orgs/organizations/${RECORD_ORG}`]: () => json({ error: 'boom' }, 500) });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-error')).toBeTruthy());
  });

  it('still renders the record when only the summary fails — the tiles go, the page does not', async () => {
    routeFetch({
      '/summary': () => json({ error: 'nope' }, 500),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-overview-summary-error')).toBeTruthy());
    expect(screen.getByTestId('org-record-header')).toBeTruthy();
    expect(screen.queryByTestId('org-overview-stat-devices')).toBeNull();
  });
});

describe('OrganizationRecordPage — permission gating', () => {
  it('hides the Devices tab from a user without devices:read', async () => {
    seedAuth(PARTNER_TOKEN, [{ resource: 'organizations', action: 'read' }] as Permission[]);
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-header')).toBeTruthy());
    // OverflowTabs renders each tab as role="tab" inside a tablist (#5090),
    // so the tab's accessible role is "tab", not "button". Querying for a
    // "button" found nothing either way, which silently made the negative
    // assertion below vacuous as well as breaking the positive one.
    expect(screen.queryByRole('tab', { name: 'Devices' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Overview' })).toBeTruthy();
  });

  it('does not link an Overview stat to a tab this user cannot open (#9020)', async () => {
    // The summary still carries devices here (route stub), so the stat renders —
    // but a link to #devices would bounce straight back to Overview.
    seedAuth(PARTNER_TOKEN, [{ resource: 'organizations', action: 'read' }] as Permission[]);
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-overview-stat-devices')).toBeTruthy());
    expect(screen.getByTestId('org-overview-stat-devices').querySelector('a')).toBeNull();
  });

  it('falls back to Overview when the hash names a tab this user cannot see', async () => {
    window.location.hash = '#devices';
    seedAuth(PARTNER_TOKEN, [{ resource: 'organizations', action: 'read' }] as Permission[]);
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-overview-tab')).toBeTruthy());
  });
});

describe('OrganizationRecordPage — Service Management mode gate (#5075 W04)', () => {
  beforeEach(() => {
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(ORG_BODY),
    });
  });

  it('hides the Tickets and Billing tabs when the partner runs Service Management off', async () => {
    useOrgStore.setState({ serviceManagementMode: 'off' } as never);
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-header')).toBeTruthy());

    expect(screen.queryByRole('tab', { name: 'Tickets' })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Contracts & Billing' })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Overview' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Contacts' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Sites' })).toBeTruthy();
  });

  it('shows the Tickets and Billing tabs when the partner runs the native mode (proves the gate, not a permissions accident)', async () => {
    useOrgStore.setState({ serviceManagementMode: 'native' } as never);
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(screen.getByTestId('org-record-header')).toBeTruthy());

    expect(screen.getByRole('tab', { name: 'Tickets' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Contracts & Billing' })).toBeTruthy();
  });
});

// #12683 spec D1: the tab's routes answer full-partner members only, so nobody else is shown it.
describe('OrganizationRecordPage — Users tab', () => {
  const READER = [{ resource: 'organizations', action: 'read' }, { resource: 'users', action: 'read' }] as Permission[];
  const SYSTEM_TOKEN = `h.${btoa(JSON.stringify({ scope: 'system' }))}.s`;
  const serve = (org: Record<string, unknown> = ORG_BODY) =>
    routeFetch({
      '/summary': () => json(SUMMARY_BODY),
      [`/orgs/${RECORD_ORG}/users`]: () => json({ data: [] }),
      [`/orgs/organizations/${RECORD_ORG}`]: () => json(org),
    });
  const usersTab = () => screen.queryByRole('tab', { name: 'Users' });
  const memberReads = () => requestedUrls.filter((url) => url.includes(`/orgs/${RECORD_ORG}/users`));

  it('is there for a full-partner member and reads this organization, not the switcher one', async () => {
    seedAuth(PARTNER_TOKEN, READER, true);
    serve();
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Users' }));
    expect(await screen.findByTestId('org-users-empty')).toHaveTextContent('Acme Dental');
    expect(window.location.hash).toBe('#users');
    expect(memberReads()).toHaveLength(1);
    expect(memberReads()[0]).not.toContain(OTHER_ORG);
  });

  it.each<[string, string, Permission[], boolean | undefined]>([
    ['a partner member with selected organizations', PARTNER_TOKEN, ADMIN_PERMISSIONS, false],
    ['a system session', SYSTEM_TOKEN, ADMIN_PERMISSIONS, true],
    ['a full-partner member without users:read', PARTNER_TOKEN, READER.slice(0, 1), true],
  ])('is not there for %s, whose #users link opens Overview without a 403', async (_who, token, permissions, wide) => {
    seedAuth(token, permissions, wide);
    serve();
    window.location.hash = '#users';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await waitFor(() => expect(window.location.hash).toBe('#overview'));
    expect(usersTab()).toBeNull();
    expect(memberReads()).toEqual([]);
  });

  it('an organization user, who has no record page at all, causes no member read', async () => {
    seedAuth(ORG_TOKEN, ADMIN_PERMISSIONS, false);
    serve();
    window.location.hash = '#users';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await act(async () => undefined);
    expect(usersTab()).toBeNull();
    expect(screen.queryByTestId('org-users-tab')).toBeNull();
    expect(memberReads()).toEqual([]);
  });

  it('waits for the answer: a #users link stays, and opens the tab when the member proves to have full access', async () => {
    seedAuth(PARTNER_TOKEN, READER, undefined);
    serve();
    window.location.hash = '#users';
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await screen.findByRole('tab', { name: 'Overview' });
    expect(usersTab()).toBeNull();
    expect(window.location.hash).toBe('#users');
    act(() => seedAuth(PARTNER_TOKEN, READER, true));
    expect(await screen.findByTestId('org-users-empty')).toBeInTheDocument();
    expect(window.location.hash).toBe('#users');
  });

  it('is not there for an archived organization, whose member routes answer 404', async () => {
    seedAuth(PARTNER_TOKEN, ADMIN_PERMISSIONS, true);
    serve({ ...ORG_BODY, status: 'archived', archivedAt: '2026-10-01T00:00:00.000Z' });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    await screen.findByRole('tab', { name: 'Overview' });
    expect(usersTab()).toBeNull();
  });
});

describe('OrganizationRecordPage — an archived organization', () => {
  const show = async (status: string, permissions?: Permission[]) => {
    seedAuth(PARTNER_TOKEN, permissions);
    routeFetch({ [`/orgs/organizations/${RECORD_ORG}`]: () => json({ ...ORG_BODY, status, archived: true }) });
    render(<OrganizationRecordPage orgId={RECORD_ORG} />);
    return screen.findByTestId('org-record-archived-banner');
  };
  const READ = ['organizations', 'reports'].map((resource) => ({ resource, action: 'read' })) as Permission[];

  it('offers no Restore to a person who can only read, and does not tell them to', async () => {
    const banner = await show('archived', READ);
    expect(banner).toHaveTextContent(/^This organization is archived and read only\.$/);
    expect(screen.queryByTestId('org-record-restore')).toBeNull();
  });

  it('offers it with organizations:write, the right of the route', async () => {
    const banner = await show('archived', [...READ, { resource: 'organizations', action: 'write' } as Permission]);
    expect(banner).toHaveTextContent('Restore it to make changes.');
    expect(screen.getByTestId('org-record-restore')).toBeInTheDocument();
  });

  it('says archived while its agents are still being removed, also in the history of reports', async () => {
    await show('offboarding');
    expect(screen.getByTestId('org-record-status')).toHaveTextContent(/^Archived$/);
    expect(await screen.findByTestId('org-report-history')).toHaveTextContent(/archived/i);
    expect(screen.getByTestId('org-report-history')).not.toHaveTextContent(/offboarding/i);
  });

  it('still says that it is being deleted for good', async () => {
    await show('purging');
    expect(screen.getByTestId('org-record-status')).not.toHaveTextContent(/^Archived$/);
  });
});
