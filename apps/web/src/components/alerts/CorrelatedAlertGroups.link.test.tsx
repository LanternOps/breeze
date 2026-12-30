import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

import CorrelatedAlertGroups from './CorrelatedAlertGroups';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const h = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => !h.denied.has(`${r}:${a}`) }),
  hasPermission: () => true,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: { canManagePartnerWide: boolean } }) => unknown) => select({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: () => Promise.resolve(payload) }) as unknown as Response;
const member = (id: string, status = 'active') => ({
  id, title: `Alert ${id}`, severity: 'high', status, device: `SRV-${id}`, deviceId: `dev-${id}`, ownerKind: 'device', triggeredAt: '2026-06-18T12:00:00.000Z',
});
const makeGroup = (id: string, alerts: ReturnType<typeof member>[]) => ({
  id, orgId: 'org-a', rootCause: alerts[0], relatedCount: alerts.length - 1, memberCount: alerts.length, alerts,
  correlationScore: 0.9, noiseReductionPercent: 50, status: 'open',
  firstSeenAt: '2026-06-18T12:00:00.000Z', lastSeenAt: '2026-06-18T12:10:00.000Z',
});

const RCA = { groupId: 'g1', scope: { orgId: 'org-a', deviceIds: [], alertIds: [], windowStart: '', windowEnd: '' }, rootCauseCandidates: [], timeline: [], gaps: [] };

let groups: ReturnType<typeof makeGroup>[];
let one: () => Response | Promise<Response>;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');

beforeEach(() => {
  vi.clearAllMocks();
  h.denied = new Set();
  window.history.replaceState(null, '', '/alerts/correlations');
  groups = [makeGroup('g1', [member('a1'), member('a2')]), makeGroup('g2', [member('b1'), member('b2')])];
  one = () => json({ group: makeGroup('g9', [member('z1'), member('z2')]) });
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false, organizationsLoaded: true, error: null, organizations: [{ id: 'org-a', name: 'Acme' }] as never, serviceManagementMode: 'native' });
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    if (url.endsWith('/explain')) return Promise.resolve(json({ rca: RCA }));
    if (init?.method === 'POST') return Promise.resolve(json({ updated: 2 }));
    if (url === '/alerts/correlations') return Promise.resolve(json({ groups }));
    if (url.startsWith('/alerts/correlations/')) return Promise.resolve(one());
    return Promise.resolve(json({ data: [] }));
  });
});

const section = async (title: string) => (await screen.findAllByText(title))[0]!.closest('section')!;
const toggle = (el: HTMLElement) => within(el).getAllByRole('button').find((b) => b.hasAttribute('aria-expanded'))!;

describe('a link to a group', () => {
  it('opens that group and not the first one', async () => {
    window.history.replaceState(null, '', '/alerts/correlations#group=g2');
    render(<CorrelatedAlertGroups />);
    expect(toggle(await section('Alert b1'))).toHaveAttribute('aria-expanded', 'true');
    expect(toggle(await section('Alert a1'))).toHaveAttribute('aria-expanded', 'false');
  });

  it('opens a group that is older than those in the list, without counting it in the tiles', async () => {
    window.history.replaceState(null, '', '/alerts/correlations#group=g9');
    render(<CorrelatedAlertGroups />);
    expect(toggle(await section('Alert z1'))).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Groups').parentElement).toHaveTextContent('2');
  });

  it('says when the group cannot be opened, and still shows the others', async () => {
    one = () => json({ error: 'Correlation group not found' }, 404);
    window.history.replaceState(null, '', '/alerts/correlations#group=g9');
    render(<CorrelatedAlertGroups />);
    expect(await screen.findByTestId('group-link-failed')).toBeInTheDocument();
    expect(screen.getAllByText('Alert a1').length).toBeGreaterThan(0);
  });

  it('keeps an older group on screen when the address moves on, and when it cannot be read again', async () => {
    window.history.replaceState(null, '', '/alerts/correlations#group=g9');
    render(<CorrelatedAlertGroups />);
    await section('Alert z1');
    // A jump to a piece of evidence replaces the hash.
    window.history.replaceState(null, '', '/alerts/correlations#evidence-1');
    const oneReads = () => fetchMock.mock.calls.filter(([url]) => url === '/alerts/correlations/g9').length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(oneReads()).toBe(2));
    expect(toggle(await section('Alert z1'))).toHaveAttribute('aria-expanded', 'true');
    one = () => json({ error: 'Boom' }, 500);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('groups-refresh-failed')).toBeInTheDocument();
    expect(toggle(await section('Alert z1'))).toHaveAttribute('aria-expanded', 'true');
    one = () => json({ error: 'Correlation group not found' }, 404);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByTestId('group-link-failed')).toBeInTheDocument();
    expect(screen.queryByText('Alert z1')).toBeNull();
  });

  it('is in the address once a group is opened, and gone when it is closed', async () => {
    render(<CorrelatedAlertGroups />);
    const g2 = await section('Alert b1');
    expect(window.location.hash).toBe('');
    fireEvent.click(toggle(g2));
    expect(window.location.hash).toBe('#group=g2');
    fireEvent.click(toggle(g2));
    expect(window.location.hash).toBe('');
  });

  it('followed while the page is open, opens that group', async () => {
    render(<CorrelatedAlertGroups />);
    const g2 = await section('Alert b1');
    act(() => { window.location.hash = '#group=g2'; window.dispatchEvent(new HashChangeEvent('hashchange')); });
    await waitFor(() => expect(toggle(g2)).toHaveAttribute('aria-expanded', 'true'));
  });
});

describe('a link to a group followed while the page is still loading', () => {
  const follow = async (list: () => Response) => {
    let first!: (res: Response) => void;
    let reads = 0;
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => {
      if (String(input) !== '/alerts/correlations') return answer(input, init);
      reads += 1;
      return reads === 1 ? new Promise<Response>((resolve) => { first = resolve; }) : Promise.resolve().then(list);
    });
    render(<CorrelatedAlertGroups />);
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => {
      window.history.replaceState(null, '', '/alerts/correlations#group=g9');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await act(async () => first(json({ groups })));
  };

  it('opens that group and only that one', async () => {
    await follow(() => json({ groups }));
    expect(toggle(await section('Alert z1'))).toHaveAttribute('aria-expanded', 'true');
    expect(toggle(await section('Alert a1'))).toHaveAttribute('aria-expanded', 'false');
  });

  it('says that the read failed, never that there are no groups, and Retry opens the group', async () => {
    let failing = true;
    await follow(() => (failing ? json({}, 500) : json({ groups })));
    expect(await screen.findByTestId('alert-groups-error')).toBeInTheDocument();
    expect(screen.queryByTestId('alert-groups-empty')).toBeNull();
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(toggle(await section('Alert z1'))).toHaveAttribute('aria-expanded', 'true');
  });
});

describe('the alerts of a group', () => {
  const openMenu = async (id: string) => {
    fireEvent.click(await screen.findByTestId(`group-alert-menu-${id}`));
  };

  it('can be acknowledged and resolved without opening them', async () => {
    render(<CorrelatedAlertGroups />);
    await openMenu('a2');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Acknowledge' }));
    await waitFor(() => expect(posts().map(([url]) => url)).toEqual(['/alerts/a2/acknowledge']));
    await openMenu('a1');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Resolve' }));
    fireEvent.click(await screen.findByTestId('alert-resolve-confirm'));
    await waitFor(() => expect(posts().map(([url]) => url)).toContain('/alerts/a1/resolve'));
  });

  it('offer only what the person may do', async () => {
    h.denied = new Set(['alerts:write']);
    render(<CorrelatedAlertGroups />);
    await openMenu('a1');
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([expect.stringContaining('Acknowledge')]);
    const g1 = await section('Alert a1');
    expect(within(g1).queryByRole('button', { name: /Resolve group/ })).toBeNull();
    expect(within(g1).getByRole('button', { name: /Acknowledge group/ })).toBeInTheDocument();
  });

  it('carry no menu for a person who may only read', async () => {
    h.denied = new Set(['alerts:write', 'alerts:acknowledge']);
    render(<CorrelatedAlertGroups />);
    const g1 = await section('Alert a1');
    expect(screen.queryByTestId('group-alert-menu-a1')).toBeNull();
    expect(within(g1).queryByRole('button', { name: /Acknowledge group/ })).toBeNull();
  });
});

describe('a ticket from the analysis', () => {
  const explain = async () => {
    render(<CorrelatedAlertGroups />);
    fireEvent.click(within(await section('Alert a1')).getAllByRole('button', { name: 'Explain group' })[0]!);
    await screen.findByRole('button', { name: 'Mark edited' });
  };

  it('is offered to a person who may create one', async () => {
    await explain();
    expect(screen.getByRole('button', { name: 'Create ticket from RCA' })).toBeInTheDocument();
  });

  it('is not offered without the permission for tickets', async () => {
    h.denied = new Set(['tickets:write']);
    await explain();
    expect(screen.queryByRole('button', { name: 'Create ticket from RCA' })).toBeNull();
  });
});
