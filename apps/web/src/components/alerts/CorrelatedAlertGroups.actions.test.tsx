import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import CorrelatedAlertGroups from './CorrelatedAlertGroups';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { i18n } from '@/lib/i18n';
import germanAlerts from '@/locales/de-DE/alerts.json';

vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => true }),
  hasPermission: () => true,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: { user: { canManagePartnerWide: boolean } }) => unknown) => select({ user: { canManagePartnerWide: true } }),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (toast: unknown) => showToast(toast) }));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: () => Promise.resolve(payload) }) as unknown as Response;

type Member = { id: string; title: string; severity: string; status: string; device: string; deviceId: string; ownerKind: string; triggeredAt: string };
const member = (id: string, status = 'active'): Member => ({
  id, title: `Alert ${id}`, severity: 'high', status, device: `SRV-${id}`, deviceId: `dev-${id}`, ownerKind: 'device', triggeredAt: '2026-06-18T12:00:00.000Z',
});
const makeGroup = (id: string, alerts: Member[], orgId = 'org-a') => ({
  id, orgId, rootCause: alerts[0], relatedCount: alerts.length - 1, memberCount: alerts.length, alerts,
  correlationScore: 0.9, noiseReductionPercent: 50, status: 'open',
  firstSeenAt: '2026-06-18T12:00:00.000Z', lastSeenAt: '2026-06-18T12:10:00.000Z',
});
const RCA = {
  groupId: 'g1',
  scope: { orgId: 'org-a', deviceIds: ['dev-a1'], alertIds: ['a1'], windowStart: '2026-06-18T06:00:00.000Z', windowEnd: '2026-06-18T13:00:00.000Z' },
  rootCauseCandidates: [{ summary: 'S1', confidence: 0.58, supportingEvidenceIds: [] }],
  suggestedNextSteps: [{ title: 'T1', rationale: 'R1', riskTier: 'low', evidenceIds: [] }],
  timeline: [{
    id: 'correlation:1', source: 'correlation', type: 'x', timestamp: '2026-06-18T12:01:00.000Z', title: 'E1', summary: 'X1',
    metadata: { evidence: ['same_device'], logOccurrences: 7 },
  }],
  gaps: [],
};

let groups: ReturnType<typeof makeGroup>[];
let post: (url: string) => Response | Promise<Response>;
let tickets: () => Response;
let listReads: number;
const postsTo = (suffix: string) => fetchMock.mock.calls.filter(([url, init]) => init?.method === 'POST' && String(url).endsWith(suffix));

const section = async (title: string) => (await screen.findAllByText(title))[0].closest('section')!;
const press = (scope: HTMLElement, name: RegExp) => fireEvent.click(within(scope).getByRole('button', { name }));

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
  groups = [makeGroup('g1', [member('a1'), member('a2', 'acknowledged'), member('a3'), member('a4', 'resolved')]), makeGroup('g2', [member('b1'), member('b2')], 'org-b')];
  post = () => json({ updated: 3, skipped: 1 });
  tickets = () => json({ data: [] });
  listReads = 0;
  useOrgStore.setState({ serviceManagementMode: 'native',
    currentOrgId: null, allOrgs: true, organizationsLoaded: true, error: null,
    organizations: [{ id: 'org-a', name: 'Acme' }, { id: 'org-b', name: 'Globex' }] as never,
  });
  fetchMock.mockImplementation((input, init) => {
    const url = String(input);
    if (init?.method === 'POST') return Promise.resolve(post(url));
    if (url === '/alerts/correlations') { listReads += 1; return Promise.resolve(json({ groups })); }
    if (url.endsWith('/tickets')) return Promise.resolve(tickets());
    if (url === '/ticket-categories') return Promise.resolve(json({ data: [] }));
    return Promise.resolve(json({ error: `unexpected ${url}` }, 404));
  });
});
afterEach(async () => { await act(() => i18n.changeLanguage('en')); });

describe('Resolve group', () => {
  it('asks first and names how many alerts it resolves, without those already resolved', async () => {
    render(<CorrelatedAlertGroups />);
    press(await section('Alert a1'), /Resolve group/);
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('3 alerts');
    expect(dialog).toHaveTextContent('Alert a1');
    expect(postsTo('/resolve')).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(postsTo('/resolve')).toHaveLength(0);
  });

  it('resolves the group that the question named, also when the list was read again meanwhile', async () => {
    groups = [groups[0]!, makeGroup('g3', [member('c1'), member('c2'), member('c3')], 'org-b')];
    render(<CorrelatedAlertGroups />);
    press(await section('Alert c1'), /Resolve group/);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Alert c1');
    groups = [makeGroup('g4', [member('d1'), member('d2'), member('d3')]), groups[1]!, groups[0]!];
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', hidden: true }));
    await section('Alert d1');
    expect(screen.getByRole('dialog')).toHaveTextContent('Alert c1');
    fireEvent.click(screen.getByTestId('group-resolve-confirm'));
    await waitFor(() => expect(postsTo('/resolve')).toHaveLength(1));
    expect(postsTo('/resolve')[0]![0]).toBe('/alerts/correlations/g3/resolve');
  });

  it('is not offered when every alert of the group is finished', async () => {
    groups = [makeGroup('g1', [member('a1', 'resolved'), member('a2', 'dismissed')])];
    render(<CorrelatedAlertGroups />);
    const g1 = await section('Alert a1');
    expect(within(g1).queryByRole('button', { name: /Resolve group/ })).toBeNull();
    expect(within(g1).getByRole('button', { name: /Acknowledge group/ })).toBeInTheDocument();
  });

  it('asks for two alerts as well', async () => {
    render(<CorrelatedAlertGroups />);
    press(await section('Alert b1'), /Resolve group/);
    expect(await screen.findByRole('dialog')).toHaveTextContent('2 alerts');
    expect(postsTo('/correlations/g2/resolve')).toHaveLength(0);
  });

  it('says how many were resolved, and that the group changed when the number is another one', async () => {
    post = () => json({ updated: 5, skipped: 0 });
    render(<CorrelatedAlertGroups />);
    press(await section('Alert a1'), /Resolve group/);
    fireEvent.click(await screen.findByTestId('group-resolve-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', message: expect.stringMatching(/^5 alerts resolved\. The group had changed.*3/),
    })));
  });

  it('a refused resolve says why and changes nothing', async () => {
    post = () => json({ error: 'You may not resolve alerts' }, 403);
    render(<CorrelatedAlertGroups />);
    press(await section('Alert a1'), /Resolve group/);
    fireEvent.click(await screen.findByTestId('group-resolve-confirm'));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'You may not resolve alerts' })));
    expect(listReads).toBe(1);
    expect(screen.getAllByText('Alert a1').length).toBeGreaterThan(0);
  });
});

describe('after an action', () => {
  it('keeps the open group open and never turns the page into a spinner', async () => {
    let answer!: (r: Response) => void;
    render(<CorrelatedAlertGroups />);
    const g2 = await section('Alert b1');
    fireEvent.click(within(g2).getByRole('button', { expanded: false }));
    expect(within(g2).getByText('Alert b2')).toBeInTheDocument();
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) =>
      url === '/alerts/correlations' ? new Promise((r) => { answer = r; }) : base(url, init));
    press(g2, /Acknowledge group/);
    await waitFor(() => expect(answer).toBeDefined());
    // The list is being read again: everything is still on screen.
    expect(within(g2).getByText('Alert b2')).toBeInTheDocument();
    groups = [groups[0], makeGroup('g2', [member('b1', 'acknowledged'), member('b2', 'acknowledged')], 'org-b')];
    await act(async () => answer(json({ groups })));
    expect(within(g2).getAllByText('Acknowledged').length).toBeGreaterThan(0);
    expect(within(g2).getByText('Alert b2')).toBeInTheDocument();
  });

  it('a list that cannot be read again leaves the groups and says so', async () => {
    render(<CorrelatedAlertGroups />);
    const g1 = await section('Alert a1');
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) =>
      url === '/alerts/correlations' ? Promise.resolve(json({}, 500)) : base(url, init));
    press(g1, /Acknowledge group/);
    expect(await screen.findByTestId('groups-refresh-failed')).toBeInTheDocument();
    expect(screen.getAllByText('Alert a1').length).toBeGreaterThan(0);
  });

  it('two quick presses send one request, also in the same tick', async () => {
    render(<CorrelatedAlertGroups />);
    const button = within(await section('Alert a1')).getByRole('button', { name: /Acknowledge group/ });
    act(() => { button.click(); button.click(); });
    await waitFor(() => expect(listReads).toBe(2));
    expect(postsTo('/acknowledge')).toHaveLength(1);
  });

  it.each([
    [/Mark wrong group/, 'Recorded: marked as a wrong group'],
    [/Dismiss grouping/, 'Recorded: grouping dismissed'],
  ])('%s shows on that group what was recorded', async (name, text) => {
    post = () => json({ success: true });
    render(<CorrelatedAlertGroups />);
    const g1 = await section('Alert a1');
    press(g1, name);
    expect(await within(g1).findByText(text)).toBeInTheDocument();
    expect(within(await section('Alert b1')).queryByText(text)).toBeNull();
  });

  it.each([[/Acknowledge group/], [/Resolve group/], [/Mark wrong group/], [/Dismiss grouping/]])(
    'the groups are read again when %s is refused because the group changed or is gone', async (name) => {
      for (const status of [404, 409]) {
        post = () => json({ error: 'Changed' }, status);
        const view = render(<CorrelatedAlertGroups />);
        const g2 = await section('Alert b1');
        const before = listReads;
        press(g2, name);
        const confirm = screen.queryByTestId('group-resolve-confirm');
        if (confirm) fireEvent.click(confirm);
        await waitFor(() => expect(listReads).toBe(before + 1));
        view.unmount();
      }
    });

  it('an older read of the groups never replaces a newer one', async () => {
    render(<CorrelatedAlertGroups />);
    await section('Alert a1');
    const reads: Array<(r: Response) => void> = [];
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) =>
      url === '/alerts/correlations' ? new Promise<Response>((r) => { reads.push(r); }) : base(url, init));
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    fireEvent.click(refresh);
    fireEvent.click(refresh);
    expect(reads).toHaveLength(2);
    await act(async () => reads[1]!(json({ groups: [makeGroup('new', [member('new'), member('n2')])] })));
    await section('Alert new');
    await act(async () => reads[0]!(json({ groups: [makeGroup('old', [member('old'), member('o2')])] })));
    expect(screen.queryByText('Alert old')).toBeNull();
    expect(screen.getAllByText('Alert new').length).toBeGreaterThan(0);
  });

  it('a refused feedback records nothing on the page', async () => {
    post = () => json({ error: 'No' }, 403);
    render(<CorrelatedAlertGroups />);
    press(await section('Alert a1'), /Mark wrong group/);
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(screen.queryByText(/^Recorded:/)).toBeNull();
  });
});

describe('whose group, and the way to its devices', () => {
  it('names the organization of each group as a link when all are selected', async () => {
    render(<CorrelatedAlertGroups />);
    expect(within(await section('Alert a1')).getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/org-a');
    expect(within(await section('Alert b1')).getByRole('link', { name: 'Globex' })).toHaveAttribute('href', '/organizations/org-b');
  });

  it('with one organization selected names the groups of the others, and only those', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false });
    render(<CorrelatedAlertGroups />);
    await section('Alert a1');
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
    expect(within(await section('Alert b1')).getByRole('link', { name: 'Globex' })).toHaveAttribute('href', '/organizations/org-b');
  });

  it('a group of an organization without a known name says so', async () => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false, organizations: [{ id: 'org-a', name: 'Acme' }] as never });
    render(<CorrelatedAlertGroups />);
    expect(await section('Alert b1')).toHaveTextContent('Unknown organization');
    expect(await section('Alert a1')).not.toHaveTextContent('Unknown organization');
  });

  it('does not call an organization unknown while the list of them is loading', async () => {
    useOrgStore.setState({ organizations: [], organizationsLoaded: false, error: null });
    render(<CorrelatedAlertGroups />);
    expect(await section('Alert a1')).not.toHaveTextContent('Unknown organization');
    press(await section('Alert a1'), /Resolve group/);
    // The question must not stay silent about it.
    expect(await screen.findByRole('dialog')).toHaveTextContent('Unknown organization');
  });

  it.each([[true], [false]])('the question names the organization when the person can see more than one (%s)', async (several) => {
    useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false, ...(several ? {} : { organizations: [{ id: 'org-a', name: 'Acme' }] as never }) });
    render(<CorrelatedAlertGroups />);
    press(await section('Alert a1'), /Resolve group/);
    const dialog = await screen.findByRole('dialog');
    if (several) expect(dialog).toHaveTextContent('Acme');
    else expect(dialog).not.toHaveTextContent('Acme');
  });

  it('links the device of the group and of each alert, and the link does not toggle the group', async () => {
    render(<CorrelatedAlertGroups />);
    const g1 = await section('Alert a1');
    const links = within(g1).getAllByRole('link', { name: 'SRV-a1' });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', '/devices/dev-a1');
    expect(within(g1).getByRole('link', { name: 'SRV-a2' })).toHaveAttribute('href', '/devices/dev-a2');
    fireEvent.click(links[0]);
    expect(within(g1).getByRole('button', { expanded: true })).toBeInTheDocument();
  });
});

describe('the 50 most recent groups', () => {
  it('says so, and the tiles name the 50 they count', async () => {
    groups = Array.from({ length: 50 }, (_, i) => makeGroup(`g${i}`, [member(`m${i}`), member(`n${i}`)]));
    render(<CorrelatedAlertGroups />);
    expect(await screen.findByTestId('groups-limit-note')).toHaveTextContent('50 most recent');
    expect(screen.getByText('Groups').parentElement).toHaveTextContent('in the 50 most recent groups');
  });

  it('says nothing below 50', async () => {
    render(<CorrelatedAlertGroups />);
    await section('Alert a1');
    expect(screen.queryByTestId('groups-limit-note')).toBeNull();
    expect(screen.queryByText(/most recent/)).toBeNull();
  });
});

describe('the ticket of a group', () => {
  const openTicketDialog = async () => {
    post = (url) => json(url.endsWith('/explain') ? { rca: RCA } : { success: true });
    render(<CorrelatedAlertGroups />);
    fireEvent.click(within(await section('Alert a1')).getAllByRole('button', { name: /Explain/ })[0]);
    fireEvent.click(await screen.findByRole('button', { name: /Create ticket from RCA/ }));
    return screen.findByTestId('alert-ticket-dialog');
  };

  it('says that a ticket is already open for it', async () => {
    tickets = () => json({ data: [{ id: 't1', internalNumber: 'T-1', status: 'closed' }, { id: 't2', internalNumber: 'T-2', status: 'open' }] });
    expect(await openTicketDialog()).toHaveTextContent('already has open ticket T-2');
    expect(fetchMock).toHaveBeenCalledWith('/alerts/a1/tickets');
  });

  it('says it also when that ticket has no number', async () => {
    tickets = () => json({ data: [{ id: 't2', internalNumber: null, status: 'open' }] });
    await openTicketDialog();
    expect(screen.getByTestId('alert-ticket-duplicate-warning')).toHaveTextContent('already has an open ticket');
  });

  it('says when it could not check', async () => {
    tickets = () => json({}, 500);
    await openTicketDialog();
    expect(screen.getByTestId('alert-ticket-duplicate-check-failed')).toBeInTheDocument();
  });

  it('writes the note and labels the evidence in the language of the page', async () => {
    i18n.addResourceBundle('de-DE', 'alerts', germanAlerts, true, true);
    await i18n.changeLanguage('de-DE');
    post = (url) => json(url.endsWith('/explain') ? { rca: RCA } : { success: true });
    render(<CorrelatedAlertGroups />);
    const g1 = await section('Alert a1');
    fireEvent.click(within(g1).getAllByRole('button', { name: germanAlerts.correlatedAlertGroups.explainIncident })[0]);
    await within(g1).findByText('E1');
    expect(g1).toHaveTextContent('gleiches Gerät');
    expect(g1).toHaveTextContent('7 Vorkommen');
    expect(g1).toHaveTextContent('Geringes Risiko');
    expect(g1.textContent).not.toMatch(/Shared evidence|same device|occurrences|low /);
    fireEvent.click(within(g1).getByRole('button', { name: germanAlerts.correlatedAlertGroups.createTicketFromRca }));
    const note = ((await screen.findByTestId('alert-ticket-description')) as HTMLTextAreaElement).value;
    expect(note).toContain('Wahrscheinliche Ursachen:');
    expect(note).toContain('Auslösende Warnung: Alert a1');
    expect(note).not.toMatch(/RCA draft|Root alert|Subject:|Window:|Likely causes|next steps|Evidence summary|confidence|risk\)/);
  });
});
