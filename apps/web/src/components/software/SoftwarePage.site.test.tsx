import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useOrgStore } from '@/stores/orgStore';

// The Software page with the real inventory and the real site hook: coming back
// to the Inventory tab never moves the header's organization.

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
// The real ritual waits on a refresh and may navigate; here it only moves the selection.
vi.mock('@/lib/orgSwitch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/orgSwitch')>()),
  applyOrgSwitch: vi.fn(async (orgId: string | null) => {
    useOrgStore.setState({ currentOrgId: orgId, allOrgs: orgId === null });
  }),
}));
vi.mock('./ComplianceDashboard', () => ({ default: () => <div data-testid="policies-tab" /> }));

import { applyOrgSwitch, orgSwitchKeptHash } from '@/lib/orgSwitch';
import SoftwarePage from './SoftwarePage';

// jsdom gives every element the width 0, which puts all tabs but one behind "More".
beforeEach(() => { vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1280); });

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_A = '11111111-2222-4333-8444-555566667777';
const ORG_B = '99999999-2222-4333-8444-555566667777';
const LIST = 'q=zoom&sort=name.asc&size=25';

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const listUrls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/software-inventory?'));
const lastParams = () => new URLSearchParams(listUrls().at(-1)!.split('?')[1]);
const zoom = async () => within(await screen.findByTestId('software-titles-table')).findByText('Zoom');
const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const selectOrg = (id: string | null) => act(() => useOrgStore.setState({ currentOrgId: id, allOrgs: id === null }));

let siteAnswer: () => Response | Promise<Response>;

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(applyOrgSwitch).mockClear();
  useOrgStore.setState({
    currentOrgId: ORG_A, allOrgs: false, organizationsLoaded: true, error: null,
    organizations: [{ id: ORG_A, name: 'Org One' }, { id: ORG_B, name: 'Org Two' }] as never,
  });
  siteAnswer = () => json({ id: SITE, name: 'North Office', orgId: ORG_A });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (input: string) => {
    const url = String(input);
    if (url.startsWith('/orgs/sites/')) return siteAnswer();
    if (url.startsWith('/software-inventory?')) {
      return json({
        data: [{ name: 'Zoom', vendor: 'Vendor', deviceCount: 2, versions: [], firstSeen: null, lastSeen: null, policyStatus: 'no_policy' }],
        pagination: { total: 1 },
      });
    }
    return json({ data: {} });
  });
  window.history.replaceState(null, '', `/software-inventory#inventory&site=${SITE}&${LIST}`);
});

/** What the header's switcher does in place: the kept hash, the new selection, the page mounted again. */
function headerSwitch(id: string | null) {
  const kept = orgSwitchKeptHash();
  cleanup();
  useOrgStore.setState({ currentOrgId: id, allOrgs: id === null });
  window.history.replaceState(null, '', `/software-inventory#${kept}`);
  render(<SoftwarePage />);
}

describe('coming back to the Inventory tab', () => {
  it.each([
    ['another organization, the page mounted again', () => headerSwitch(ORG_B), ORG_B],
    ['all organizations, the page mounted again', () => headerSwitch(null), null],
    ['another organization in place', () => selectOrg(ORG_B), ORG_B],
  ])('the header keeps %s, and the list comes back without the site', async (_name, change, selected) => {
    render(<SoftwarePage />);
    await zoom();
    change();
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'mismatch'));
    tab('Policies');
    await screen.findByTestId('policies-tab');
    tab('Inventory');
    await zoom();
    await settle();
    expect(useOrgStore.getState().currentOrgId).toBe(selected);
    expect(applyOrgSwitch).not.toHaveBeenCalled();
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
    expect(lastParams().has('siteId')).toBe(false);
    expect(lastParams().get('orgId')).toBe(selected);
  });

  it('the header keeps an organization chosen on the Policies tab', async () => {
    render(<SoftwarePage />);
    await zoom();
    tab('Policies');
    selectOrg(ORG_B);
    tab('Inventory');
    await zoom();
    await settle();
    expect(useOrgStore.getState().currentOrgId).toBe(ORG_B);
    expect(window.location.hash).toBe(`#inventory&${LIST}`);
  });

  it('the header keeps an organization chosen before the site had answered', async () => {
    let answer!: (r: Response) => void;
    siteAnswer = () => new Promise<Response>((r) => { answer = r; });
    render(<SoftwarePage />);
    await waitFor(() => expect(answer).toBeDefined());
    selectOrg(ORG_B);
    tab('Policies');
    siteAnswer = () => json({ id: SITE, name: 'North Office', orgId: ORG_A });
    tab('Inventory');
    await settle();
    expect(useOrgStore.getState().currentOrgId).toBe(ORG_B);
  });

  it('a site of the selected organization comes back', async () => {
    render(<SoftwarePage />);
    await zoom();
    tab('Policies');
    tab('Inventory');
    await zoom();
    expect(window.location.hash).toBe(`#inventory&site=${SITE}&${LIST}`);
    expect(lastParams().get('siteId')).toBe(SITE);
  });

  it('a site that cannot be read comes back as that, never as the whole list', async () => {
    siteAnswer = () => json({ error: 'x' }, 404);
    render(<SoftwarePage />);
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound'));
    tab('Policies');
    tab('Inventory');
    await waitFor(() => expect(screen.getByTestId('site-scope-chip')).toHaveAttribute('data-status', 'notFound'));
    expect(listUrls()).toEqual([]);
  });
});
