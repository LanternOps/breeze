/** One finding beside the list: what is known of it, and every way in which that cannot be shown. */
import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FINDING_KINDS, type FindingDetail, type FindingKey, type FindingRow } from '@breeze/shared';

const { fetchWithAuth, showToast, flags, sending } = vi.hoisted(() => ({
  fetchWithAuth: vi.fn(),
  showToast: vi.fn(),
  flags: { ENABLE_EDR_INTEGRATIONS: true },
  // Stands in for the actions of the rows, which are a part of their own.
  sending: { pending: null as string | null, pendingKey: null as string | null, run: null as null | ((key: string) => void) },
}));
vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth }));
vi.mock('@/lib/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get ENABLE_EDR_INTEGRATIONS() { return flags.ENABLE_EDR_INTEGRATIONS; },
}));
vi.mock('../../shared/Toast', () => ({ showToast }));
vi.mock('./findingActions', () => ({
  useFindingActions: ({ rowOf, onChanged }: { rowOf(key: string): FindingRow | undefined; onChanged(): void }) => ({
    actions: [{
      id: 'quarantine', label: 'Quarantine', permission: 'devices:execute', surfaces: ['row', 'bulk'],
      visibleFor: (row: FindingRow) => row.actions.some(({ name }) => name === 'quarantine'),
      appliesTo: () => true as const,
      run: async ({ ids }: { ids: string[] }) => {
        sending.run?.(rowOf(ids[0]!)?.title ?? 'not known');
        sending.pending = 'quarantine';
        sending.pendingKey = ids[0]!;
        onChanged();
      },
    }],
    dialog: <div data-testid="action-dialog" />,
    pendingOf: (key: string) => (key === sending.pendingKey ? sending.pending : null),
  }),
}));

import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { FindingDrawer } from './FindingDrawer';
import { EXAMPLE_DEVICE, EXAMPLE_ORG, exampleDetail, exampleRow } from './threatsTestKit';

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, statusText: String(status), json: async () => body }) as Response;
const signIn = (...grants: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', permissions: grants.map(([resource, action]) => ({ resource, action })) } } as never);

const RULE = {
  engine: 'yara', ruleName: 'example_rule', ruleId: 'r1', ruleSetId: 's1', ruleSet: { id: 's1', name: 'Example set', isBuiltin: false, partnerWide: false },
  tags: [], matchedStrings: [], sha256: null, quarantinedTo: null, quarantineFailed: false,
};
const breezeThreat = (row: FindingRow, over = {}) => ({
  id: row.id, deviceId: row.device!.id, orgId: row.orgId, deviceName: 'pc-01', deviceDisplayName: 'Front desk', name: row.title,
  category: 'malware', severity: 'high', status: 'active', detectedAt: row.foundAt, filePath: row.filePath, ...over,
});

let routes: Record<string, () => Promise<Response>>;
const serve = (row: FindingRow, res: () => Promise<Response>) => { routes[`/security/findings/${row.kind}/${row.id}`] = res; };
const serveDetail = (row: FindingRow, over: Partial<FindingDetail> = {}) => {
  serve(row, async () => answer({ data: exampleDetail(row, over) }));
  if (row.kind !== 'breeze') return;
  routes[`/security/threats/${row.id}/details`] = async () => answer({ data: { threat: breezeThreat(row), rule: RULE } });
  routes[`/security/threats/${row.device!.id}?limit=100`] = async () =>
    answer({ data: [breezeThreat(row), breezeThreat(row, { id: 'other', name: 'Other-Test-File' })], pagination: { total: 2 } });
};
const asked = (path: string) => fetchWithAuth.mock.calls.filter(([url]) => url === path).length;

const onClose = vi.fn();
const onChanged = vi.fn();
const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const open = async (key: FindingKey) => {
  const view = render(<FindingDrawer findingKey={key} onClose={onClose} onChanged={onChanged} />);
  await settle();
  return { ...view, show: async (next: FindingKey | null) => { view.rerender(<FindingDrawer findingKey={next} onClose={onClose} onChanged={onChanged} />); await settle(); } };
};
const drawer = () => screen.getByTestId('finding-drawer');

beforeEach(() => {
  flags.ENABLE_EDR_INTEGRATIONS = true;
  sending.pending = null;
  sending.pendingKey = null;
  sending.run = null;
  routes = {};
  signIn(['devices', 'read'], ['devices', 'execute'], ['alerts', 'read'], ['alerts', 'write']);
  useOrgStore.setState({ organizations: [EXAMPLE_ORG] as never, organizationsLoaded: true, currentOrgId: EXAMPLE_ORG.id, allOrgs: false, error: null });
  fetchWithAuth.mockImplementation(async (url: string) => (routes[url] ? routes[url]!() : answer({ error: 'no such route' }, 404)));
});

describe('what the drawer shows', () => {
  it('draws and reads nothing without a finding', async () => {
    render(<FindingDrawer findingKey={null} onClose={onClose} onChanged={onChanged} />);
    await settle();
    expect(screen.queryByRole('dialog', { name: /./ })).toBeNull();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it.each(FINDING_KINDS)('%s: its fields', async (kind) => {
    const row = exampleRow(kind);
    serveDetail(row);
    await open(row.key);
    expect(screen.getByRole('dialog', { name: row.title })).toBe(drawer());
    const source = { breeze: 'Breeze', s1: 'SentinelOne', huntress: 'Huntress', edr: 'Bitdefender GravityZone' }[kind];
    const severity = { breeze: 'High', s1: 'Critical', huntress: 'Medium', edr: 'Unknown' }[kind];
    for (const text of [source, severity, 'Open', 'Front desk', 'pc-01', formatDateTime(row.foundAt), 'What was found.', 'What to do about it.', 'T1059']) {
      expect(drawer()).toHaveTextContent(text);
    }
    if (row.filePath) expect(drawer()).toHaveTextContent(row.filePath);
    expect(within(drawer()).getByRole('link', { name: 'Front desk' })).toHaveAttribute('href', `/devices/${row.device!.id}`);
  });

  it.each(FINDING_KINDS)('%s: an empty field leaves no empty line', async (kind) => {
    const row = exampleRow(kind, { category: null, filePath: null, processName: null, device: null, vendorLink: null });
    serve(row, async () => answer({ data: exampleDetail(row, { description: null, recommendation: null, mitre: [] }) }));
    await open(row.key);
    const terms = [...drawer().querySelectorAll('dl dt')].map((dt) => dt.textContent);
    expect(terms).toEqual(kind === 'breeze' || kind === 's1' ? ['Source', 'Status at the source', 'Found'] : ['Source', 'Found']);
    for (const dd of drawer().querySelectorAll('dd')) expect(dd).not.toBeEmptyDOMElement();
    expect(drawer()).not.toHaveTextContent(/Description|Recommendation|Techniques|Device/);
  });

  it('a closed finding: when, and the word of the source where it says more', async () => {
    const row = exampleRow('breeze', { status: 'allowed' });
    serveDetail(row);
    await open(row.key);
    expect(drawer()).toHaveTextContent('Closed');
    expect(drawer()).toHaveTextContent('Restored');
    expect(drawer()).toHaveTextContent(formatDateTime(row.closedAt));
  });

  it('names the organization of a finding without a device while all are in view', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    const row = exampleRow('huntress', { device: null });
    serveDetail(row);
    await open(row.key);
    expect(within(drawer()).getByRole('link', { name: 'Example Org' })).toHaveAttribute('href', `/organizations/${EXAMPLE_ORG.id}`);
  });

  it('says why the last action failed', async () => {
    const row = exampleRow('breeze');
    serveDetail(row, { lastActionError: 'the file is in use' });
    await open(row.key);
    expect(screen.getByTestId('finding-drawer-last-failure')).toHaveTextContent('the file is in use');
  });

  const failure = { action: 'quarantine', at: '2026-12-02T10:00:00.000Z' } as const;
  const failed = () => screen.queryByTestId('finding-drawer-last-failure');

  it.each(['the file is in use', null])('says which action failed and when, with the reason where there is one: %s', async (reason) => {
    const row = exampleRow('breeze', { lastActionFailure: failure });
    serveDetail(row, { lastActionError: reason });
    await open(row.key);
    expect(failed()).toHaveTextContent(`Last try failed: Quarantine, ${formatDateTime(failure.at)}${reason ?? ''}`);
  });

  it.each([['quarantine', false], ['remove', true]] as const)('while %s is under way, a failed quarantine is shown: %s', async (pending, shown) => {
    const row = exampleRow('breeze', { lastActionFailure: failure });
    serveDetail(row, { lastActionError: 'the file is in use' });
    Object.assign(sending, { pending, pendingKey: row.key });
    await open(row.key);
    expect(failed() !== null).toBe(shown);
  });

  it('a server that does not send the time: the reason stays also while an action is under way', async () => {
    const row = exampleRow('breeze');
    serveDetail(row, { lastActionError: 'the file is in use' });
    Object.assign(sending, { pending: 'quarantine', pendingKey: row.key });
    await open(row.key);
    expect(failed()).toHaveTextContent('The last action failed');
  });

  it('links to the incident for a viewer who may open it, and says to others that there is one', async () => {
    const linked = exampleRow('s1', { incident: { id: 'inc-7' } });
    serveDetail(linked);
    const view = await open(linked.key);
    expect(within(drawer()).getByRole('link', { name: 'Open incident' })).toHaveAttribute('href', '/incidents/inc-7');
    const told = exampleRow('edr', { hasIncident: true });
    serveDetail(told);
    await view.show(told.key);
    expect(drawer()).toHaveTextContent('Has an incident');
    expect(within(drawer()).queryByRole('link', { name: 'Open incident' })).toBeNull();
  });
});

describe('a Breeze finding', () => {
  it('also shows its rule, its timeline and the other threats of the device', async () => {
    const row = exampleRow('breeze');
    serveDetail(row);
    await open(row.key);
    expect(within(drawer()).getByTestId('threat-rule-name')).toHaveTextContent('example_rule');
    expect(drawer()).toHaveTextContent('Threat detected');
    expect(drawer()).toHaveTextContent('Eicar-Test-File was detected on Front desk.');
    expect(within(drawer()).getByTestId('security-threat-related')).toHaveTextContent('Other-Test-File');
    // The parts, without the page around them.
    expect(drawer().querySelector('h1')).toBeNull();
    expect(drawer().querySelector('.shadow-xs')).toBeNull();
  });

  it('keeps the finding when these cannot be read, with Retry', async () => {
    const row = exampleRow('breeze');
    serveDetail(row);
    const details = routes[`/security/threats/${row.id}/details`]!;
    routes[`/security/threats/${row.id}/details`] = async () => answer({}, 500);
    await open(row.key);
    expect(drawer()).toHaveTextContent('What was found.');
    routes[`/security/threats/${row.id}/details`] = details;
    fireEvent.click(within(screen.getByTestId('finding-drawer-breeze-error')).getByRole('button'));
    await settle();
    expect(screen.getByTestId('threat-rule-name')).toBeInTheDocument();
  });

  it.each(['s1', 'huntress', 'edr'] as const)('%s asks for none of it', async (kind) => {
    const row = exampleRow(kind);
    serveDetail(row);
    await open(row.key);
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual([`/security/findings/${kind}/${row.id}`]);
  });
});

describe('what cannot be shown', () => {
  it('404 with notFound: the threat is gone or not visible, without Retry', async () => {
    const row = exampleRow('s1');
    serve(row, async () => answer({ error: 'Finding not found', notFound: 'finding' }, 404));
    await open(row.key);
    expect(screen.getByTestId('finding-drawer-gone')).toBeInTheDocument();
    expect(within(drawer()).queryByRole('button', { name: /try again|retry/i })).toBeNull();
  });

  it('while one organization is chosen it says that the threat can be of another one', async () => {
    const row = exampleRow('s1');
    serve(row, async () => answer({ error: 'Finding not found', notFound: 'finding' }, 404));
    const view = await open(row.key);
    expect(screen.getByTestId('finding-drawer-gone')).toHaveTextContent('another organization than the one chosen');
    act(() => useOrgStore.setState({ currentOrgId: null, allOrgs: true }));
    await view.show(row.key);
    expect(screen.getByTestId('finding-drawer-gone')).not.toHaveTextContent('another organization');
  });

  it('a 401 draws no error: the sign-in redirect takes over', async () => {
    const row = exampleRow('s1');
    serve(row, async () => answer({ error: 'Unauthorized' }, 401));
    await open(row.key);
    expect(screen.queryByTestId('finding-drawer-error')).toBeNull();
    expect(screen.queryByTestId('finding-drawer-gone')).toBeNull();
  });

  it('404 without it: this server does not have the list yet, with Retry', async () => {
    const row = exampleRow('s1');
    await open(row.key);
    expect(screen.getByTestId('finding-drawer-error')).toHaveTextContent('This server does not have the combined threat list yet. Try again after the update.');
    serveDetail(row);
    fireEvent.click(within(drawer()).getByRole('button', { name: /try again|retry/i }));
    await settle();
    expect(drawer()).toHaveTextContent('What was found.');
  });

  it('403 says that there is no access, and not that there is nothing', async () => {
    const row = exampleRow('s1');
    serve(row, async () => answer({ error: 'Forbidden' }, 403));
    await open(row.key);
    expect(screen.getByTestId('finding-drawer-denied')).toBeInTheDocument();
    expect(screen.queryByTestId('finding-drawer-gone')).toBeNull();
  });

  it.each([['a 500', async () => answer({}, 500)], ['no answer', async () => { throw new TypeError('Failed to fetch'); }], ['an answer without a finding', async () => answer({})]])('%s: it failed, with Retry', async (_name, res) => {
    const row = exampleRow('s1');
    serve(row, res);
    await open(row.key);
    expect(screen.getByTestId('finding-drawer-error')).toHaveTextContent('The threat could not be loaded');
    expect(within(drawer()).getByRole('button', { name: /try again|retry/i })).toBeInTheDocument();
  });

  it('an address that names no finding asks for nothing', async () => {
    await open('nonsense' as FindingKey);
    expect(screen.getByTestId('finding-drawer-gone')).toBeInTheDocument();
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('shows that it is loading', async () => {
    const row = exampleRow('s1');
    serve(row, () => new Promise(() => {}));
    await open(row.key);
    expect(await screen.findByTestId('finding-drawer-loading')).toBeInTheDocument();
  });
});

describe('links to the vendor', () => {
  it('open in a new tab, and only when there is one', async () => {
    const row = exampleRow('huntress');
    serveDetail(row);
    const view = await open(row.key);
    const link = within(drawer()).getByRole('link', { name: /Open in Huntress/ });
    expect(link).toHaveAttribute('href', row.vendorLink);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    const without = exampleRow('huntress', { id: 'e0000000-0000-4000-8000-000000000002', vendorLink: null });
    serveDetail(without);
    await view.show(without.key);
    expect(within(drawer()).queryByRole('link', { name: /Open in/ })).toBeNull();
  });

  it('never one that is not https', async () => {
    const row = exampleRow('huntress', { vendorLink: 'javascript:alert(1)' });
    serveDetail(row);
    await open(row.key);
    expect(within(drawer()).queryByRole('link', { name: /Open in/ })).toBeNull();
  });
});

describe('actions', () => {
  it.each([['huntress', 'Huntress'], ['edr', 'Bitdefender GravityZone']] as const)('%s: says once that Breeze cannot act on it', async (kind, name) => {
    const row = exampleRow(kind);
    serveDetail(row);
    await open(row.key);
    expect(within(drawer()).getAllByText(`Breeze cannot act on ${name} findings. Work on it in ${name}.`)).toHaveLength(1);
  });

  it.each(['breeze', 's1'] as const)('%s: does not say so', async (kind) => {
    const row = exampleRow(kind);
    serveDetail(row);
    await open(row.key);
    expect(screen.queryByTestId('finding-drawer-no-actions')).toBeNull();
  });

  it('with the EDR switch off a SentinelOne finding is for reading, and says where to work on it', async () => {
    flags.ENABLE_EDR_INTEGRATIONS = false;
    const row = exampleRow('s1');
    serveDetail(row);
    await open(row.key);
    expect(screen.getByTestId('finding-drawer-no-actions')).toHaveTextContent('Work on it in SentinelOne.');
    expect(screen.getByTestId('finding-drawer-no-actions')).not.toHaveTextContent('cannot act');
  });

  it('an action under way is shown and not offered again', async () => {
    const run = vi.fn();
    sending.run = run;
    const row = exampleRow('breeze');
    serveDetail(row);
    await open(row.key);
    fireEvent.click(screen.getByTestId(`finding-drawer-menu-${row.key}`));
    await act(async () => { fireEvent.click(screen.getByTestId(`finding-drawer-action-quarantine-${row.key}`)); });
    await settle();
    expect(run).toHaveBeenCalledWith(row.title);
    expect(screen.getByTestId('finding-drawer-pending')).toHaveTextContent('Quarantine sent');
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(asked(`/security/findings/breeze/${row.id}`)).toBe(2);
    fireEvent.click(screen.getByTestId(`finding-drawer-menu-${row.key}`));
    expect(screen.queryByTestId(`finding-drawer-action-quarantine-${row.key}`)).toBeNull();
    expect(screen.getByTestId(`finding-drawer-action-create_incident-${row.key}`)).toBeInTheDocument();
  });

  it('draws the question of an action', async () => {
    const row = exampleRow('s1');
    serveDetail(row);
    await open(row.key);
    expect(screen.getByTestId('action-dialog')).toBeInTheDocument();
  });

  it('creates an incident, and then links to it', async () => {
    const row = exampleRow('huntress');
    serveDetail(row);
    routes['/incidents'] = async () => answer({ id: 'inc-1' }, 201);
    await open(row.key);
    fireEvent.click(screen.getByTestId(`finding-drawer-menu-${row.key}`));
    const create = screen.getByTestId(`finding-drawer-action-create_incident-${row.key}`);
    await act(async () => { fireEvent.click(create); });
    fireEvent.click(screen.getByTestId('promotion-confirm'));
    await settle();
    expect(asked('/incidents')).toBe(1);
    expect(within(drawer()).getByRole('link', { name: 'Open incident' })).toHaveAttribute('href', '/incidents/inc-1');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('a viewer without the permissions has no menu', async () => {
    signIn(['devices', 'read']);
    const row = exampleRow('breeze');
    serveDetail(row);
    await open(row.key);
    expect(screen.queryByTestId(`finding-drawer-menu-${row.key}`)).toBeNull();
    expect(drawer()).toHaveTextContent('What was found.');
  });

  it('the finding stays when reading it again fails', async () => {
    const row = exampleRow('s1');
    serveDetail(row);
    await open(row.key);
    serve(row, async () => answer({}, 500));
    fireEvent.click(screen.getByTestId(`finding-drawer-menu-${row.key}`));
    await act(async () => { fireEvent.click(screen.getByTestId(`finding-drawer-action-quarantine-${row.key}`)); });
    await settle();
    expect(drawer()).toHaveTextContent('What was found.');
    expect(screen.getByTestId('finding-drawer-stale')).toBeInTheDocument();
  });
});

describe('moving on', () => {
  it('another key loads the other finding, and a late answer for the first is dropped', async () => {
    const first = exampleRow('s1');
    const second = exampleRow('huntress');
    let late!: (res: Response) => void;
    serve(first, () => new Promise((resolve) => { late = resolve; }));
    serveDetail(second);
    const view = await open(first.key);
    await view.show(second.key);
    await act(async () => late(answer({ data: exampleDetail(first) })));
    await settle();
    expect(screen.getByRole('dialog', { name: second.title })).toBeInTheDocument();
    expect(drawer()).not.toHaveTextContent('example.exe');
  });

  it('the focus goes back to the row on closing', async () => {
    const row = exampleRow('s1');
    serveDetail(row);
    function Page() {
      const [key, setKey] = useState<FindingKey | null>(null);
      return (
        <>
          <button type="button" onClick={() => setKey(row.key)}>the row</button>
          <FindingDrawer findingKey={key} onClose={() => setKey(null)} onChanged={onChanged} />
        </>
      );
    }
    render(<Page />);
    const button = screen.getByRole('button', { name: 'the row' });
    button.focus();
    fireEvent.click(button);
    await settle();
    await waitFor(() => expect(drawer().contains(document.activeElement)).toBe(true));
    fireEvent.click(screen.getByTestId('finding-drawer-close'));
    expect(screen.queryByTestId('finding-drawer')).toBeNull();
    expect(button).toHaveFocus();
  });
});

describe('in a list that is fixed to a device', () => {
  const OTHER_ORG = { id: '0a000000-0000-4000-8000-000000000002', name: 'Second Org' };
  const ofDevice = (key: FindingKey | null, deviceId: string = EXAMPLE_DEVICE.id) =>
    <FindingDrawer findingKey={key} orgId={EXAMPLE_ORG.id} deviceId={deviceId} onClose={onClose} onChanged={onChanged} />;
  const path = (row: FindingRow) => `/security/findings/${row.kind}/${row.id}`;
  const namedOrg = (row: FindingRow) => fetchWithAuth.mock.calls.filter(([url]) => url === path(row)).map(([, init]) => init?.orgIdOverride);
  const standOn = (org: { id: string } | null, loaded = true) => useOrgStore.setState({
    organizations: (loaded ? [EXAMPLE_ORG, OTHER_ORG] : []) as never, organizationsLoaded: loaded, currentOrgId: org?.id ?? null, allOrgs: loaded && org === null, error: null,
  });
  const row = exampleRow('s1');

  it.each([
    { name: 'on another organization', set: () => standOn(OTHER_ORG) },
    { name: 'on all organizations', set: () => standOn(null) },
    { name: 'on none yet', set: () => standOn(null, false) },
  ])('asks with its organization while the header stands $name', async ({ set }) => {
    set();
    serveDetail(row);
    render(ofDevice(row.key));
    await settle();
    expect(namedOrg(row)).toEqual([EXAMPLE_ORG.id]);
    expect(drawer()).toHaveTextContent('What was found.');
  });

  it('a switch of the header changes nothing: the finding stays, and is not asked for again', async () => {
    serveDetail(row);
    render(ofDevice(row.key));
    await settle();
    act(() => standOn(OTHER_ORG));
    await settle();
    expect(drawer()).toHaveTextContent('What was found.');
    expect(namedOrg(row)).toHaveLength(1);
  });

  it.each([
    { name: 'of another device', device: { ...EXAMPLE_DEVICE, id: '0d000000-0000-4000-8000-000000000009', displayName: 'Back office' } },
    { name: 'without a device', device: null },
  ])('a finding $name is not here: no facts, no actions', async ({ device }) => {
    const other = exampleRow('s1', { title: 'Elsewhere.exe', device });
    serveDetail(other);
    render(ofDevice(other.key));
    await settle();
    expect(screen.getByTestId('finding-drawer-gone')).toHaveTextContent('This threat is not here');
    expect(drawer()).toHaveTextContent('not a threat of this device');
    for (const text of ['Elsewhere.exe', 'Back office', 'What was found.', 'chosen at the top']) expect(drawer()).not.toHaveTextContent(text);
    expect(within(drawer()).queryByRole('button', { name: /^Actions for/ })).toBeNull();
  });

  it('a late answer for the device before is not shown on the next one', async () => {
    let answerLate = (_: Response) => {};
    serve(row, () => new Promise((resolve) => { answerLate = resolve; }));
    const view = render(ofDevice(row.key));
    await settle();
    serveDetail(row);
    view.rerender(ofDevice(row.key, '0d000000-0000-4000-8000-000000000009'));
    await settle();
    await act(async () => answerLate(answer({ data: exampleDetail(row) })));
    await settle();
    expect(screen.getByTestId('finding-drawer-gone')).toBeInTheDocument();
    expect(drawer()).not.toHaveTextContent('What was found.');
  });
});
