import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/listPreferences', () => ({
  saveListPreferences: vi.fn((_listId: string, prefs: unknown) => Promise.resolve(prefs)),
}));
vi.mock('../devices/deviceAttentionCounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/deviceAttentionCounts')>()),
  useDeviceAttentionCounts: vi.fn(() => () => ({ state: 'loading' })),
}));
const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (toast: unknown) => showToast(toast) }));

import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { UnsavedFormsContext } from '../settings/unsavedForms';
import CisBaselineDrawer from './CisBaselineDrawer';

const fetchMock = vi.mocked(fetchWithAuth);
const answer = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, statusText: '', json: async () => body }) as unknown as Response;
const page = (data: unknown[], total = data.length) => answer({ data, pagination: { total } });

const BASELINE = {
  id: 'b1', orgId: 'org-1', partnerId: null, name: 'Servers L1', osType: 'windows', level: 'l1', benchmarkVersion: '3.0.0', isActive: true,
  scanSchedule: { enabled: true, intervalHours: 24, nextScanAt: '2026-10-02T00:00:00.000Z' }, customExclusions: ['9.9.9'],
};
const fail = (checkId: string, severity: string, status = 'fail') => ({ checkId, title: `Title of ${checkId}`, severity, status });
const result = (i: number, findings: unknown[], extra: Record<string, unknown> = {}, status = 'online') => ({
  result: { id: `r${i}`, orgId: 'org-1', score: 40, checkedAt: '2026-10-01T00:00:00.000Z', findings, ...extra },
  baseline: { id: 'b1', name: 'Servers L1' },
  device: { id: `d${i}`, hostname: `host-${i}`, displayName: null, status, osType: 'windows' },
});
const RESULTS = [
  result(1, [fail('1.1', 'low'), fail('2.2', 'critical'), fail('3.3', 'high', 'pass')]),
  result(2, [fail('1.1', 'low')], {}, 'offline'),
  // A scan that measured nothing says nothing about a check.
  result(3, [fail('1.1', 'low')], { score: null }),
];

type Reply = Response | Promise<Response>;
interface Served { baselines?: () => Reply; results?: () => Reply; requests?: () => Reply; remediate?: (body: { deviceId: string }) => Reply }
const serve = ({ baselines, results, requests, remediate }: Served = {}) =>
  fetchMock.mockImplementation(async (url, init) => {
    const path = String(url);
    if (path === '/cis/remediate') return remediate!(JSON.parse(String(init?.body)));
    if (path.startsWith('/cis/baselines')) return baselines?.() ?? page([BASELINE]);
    if (path.startsWith('/cis/compliance')) return results?.() ?? page(RESULTS);
    if (path.startsWith('/cis/remediations')) return requests?.() ?? page([]);
    return answer({ data: [] });
  });
const stored = () => answer({ actionIds: ['a1'], approvalStatus: 'pending' }, 201);
const sent = () => fetchMock.mock.calls.filter(([url]) => url === '/cis/remediate').map(([, init]) => JSON.parse(String(init?.body)));

const onCheck = vi.fn();
const onClose = vi.fn();
const onMutate = vi.fn();
const drawer = (checkId: string | null = null, refreshKey = 0) => (
  <CisBaselineDrawer baselineId="b1" checkId={checkId} refreshKey={refreshKey} onCheck={onCheck} onClose={onClose} onMutate={onMutate} />
);

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/cis-hardening#baselines&baseline=b1');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false, error: null, organizationsLoaded: true, organizations: [{ id: 'org-1', name: 'Acme' }] } as never);
  serve();
});

describe('the drawer of a CIS baseline', () => {
  it('says what the baseline sets and links to its results', async () => {
    render(drawer());
    expect(await screen.findByRole('dialog', { name: 'Servers L1' })).toBeInTheDocument();
    const facts = screen.getByTestId('cis-baseline-facts');
    for (const text of ['Windows', 'L1', '3.0.0', 'Active', 'Every 24h', '1 excluded check', '9.9.9', 'Next scan']) expect(facts).toHaveTextContent(text);
    expect(screen.getByRole('link', { name: 'Show the results of this baseline' })).toHaveAttribute('href', '#compliance&baselineId=b1');
  });

  it('names no next scan for a baseline that is not scanned', async () => {
    serve({ baselines: () => page([{ ...BASELINE, isActive: false }]) });
    render(drawer());
    expect(await screen.findByTestId('cis-baseline-facts')).not.toHaveTextContent('Next scan');
  });

  it('lists each failed check once, the most severe first, with the number of its devices', async () => {
    render(drawer());
    const list = await screen.findByTestId('cis-failed-checks');
    const rows = within(list).getAllByRole('listitem').map((row) => row.textContent);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/critical2\.2Title of 2\.21 device$/);
    expect(rows[1]).toMatch(/low1\.1Title of 1\.12 devices$/);
    fireEvent.click(screen.getByRole('button', { name: '1.1: 2 devices' }));
    expect(onCheck).toHaveBeenCalledWith('1.1');
    expect(screen.queryByTestId('cis-failed-checks-partial')).toBeNull();
  });

  it('says when it read only a part of the results', async () => {
    serve({ results: () => page(RESULTS, 340) });
    render(drawer());
    expect(await screen.findByTestId('cis-failed-checks-partial')).toHaveTextContent('From the 3 results with the lowest scores, of 340 results.');
    // The number counts these results only, and says so itself.
    const number = screen.getByTestId('cis-failed-check-1.1');
    expect(number).toHaveTextContent('2 devices among the 3 lowest results');
    expect(number).toHaveAccessibleName('1.1: 2 devices among the 3 lowest results');
    expect(screen.getByTestId('cis-failed-check-2.2')).toHaveTextContent('1 device among the 3 lowest results');
  });

  it('says that nothing fails, and tells it from a baseline whose scans gave no score', async () => {
    serve({ results: () => page([result(1, [])]) });
    const { unmount } = render(drawer());
    expect(await screen.findByTestId('cis-failed-checks-empty')).toHaveTextContent('No failed findings.');
    unmount();
    serve({ results: () => page([]) });
    render(drawer());
    expect(await screen.findByTestId('cis-failed-checks-empty')).toHaveTextContent('No scored results for this baseline.');
  });

  it('says that a baseline of a link is not there', async () => {
    serve({ baselines: () => page([]) });
    render(drawer());
    expect(await screen.findByTestId('cis-baseline-drawer-missing')).toBeInTheDocument();
  });

  it('shows failed reads with Retry, not an empty list', async () => {
    serve({ results: () => answer({}, 500) });
    render(drawer());
    expect(await screen.findByTestId('cis-failed-checks-error')).toBeInTheDocument();
    serve();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('cis-failed-checks')).toBeInTheDocument();
  });

  it('shows a failed read of the baseline with Retry', async () => {
    serve({ baselines: () => answer({}, 500) });
    render(drawer());
    expect(await screen.findByTestId('cis-baseline-drawer-error')).toBeInTheDocument();
    expect(screen.queryByTestId('cis-baseline-drawer-missing')).toBeNull();
  });
});

describe('the devices that fail a check', () => {
  const openRequest = async () => {
    render(drawer('1.1'));
    const table = await screen.findByTestId('cis-check-devices-table');
    fireEvent.click(await within(table).findByRole('checkbox', { name: /select all/i }));
    fireEvent.click(await screen.findByTestId('cis-check-devices-bulk-action-cis-remediation-request'));
    return screen.findByTestId('cis-remediation-request');
  };
  const confirmButton = () => screen.getByTestId('cis-remediation-request-confirm');
  /** Presses the button once it can be pressed: whether a request waits is read first. */
  const confirm = async () => {
    await waitFor(() => expect(confirmButton()).not.toHaveAttribute('aria-disabled', 'true'));
    fireEvent.click(confirmButton());
  };

  it('are the devices the number counted', async () => {
    render(drawer('1.1'));
    const table = await screen.findByTestId('cis-check-devices-table');
    expect(await within(table).findByText('host-1')).toBeInTheDocument();
    expect(within(table).getByText('host-2')).toBeInTheDocument();
    expect(within(table).queryByText('host-3')).toBeNull();
    fireEvent.click(screen.getByTestId('cis-failed-checks-back'));
    expect(onCheck).toHaveBeenCalledWith(null);
  });

  it('offers no request to a user the server would refuse', async () => {
    useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }] } } as never);
    render(drawer('1.1'));
    const table = await screen.findByTestId('cis-check-devices-table');
    await within(table).findByText('host-1');
    expect(screen.queryByRole('button', { name: /Request remediation/ })).toBeNull();
  });

  it('asks with the check, the devices and who decides, and sends nothing before the answer', async () => {
    const question = await openRequest();
    expect(question).toHaveTextContent('Request remediation of 1.1?');
    expect(question).toHaveTextContent('Title of 1.1');
    expect(question).toHaveTextContent('2 devices');
    expect(question).toHaveTextContent('until the request is approved');
    expect(within(question).getByTestId('cis-remediation-request-devices')).toHaveTextContent(/host-1.*host-2 \(Offline\)/);
    expect(sent()).toEqual([]);
  });

  it('asks for each device once, for this check only, and says where the requests wait', async () => {
    serve({ remediate: () => stored() });
    const question = await openRequest();
    fireEvent.change(within(question).getByLabelText('Reason (optional)'), { target: { value: ' audit ' } });
    await confirm();
    await waitFor(() => expect(screen.queryByTestId('cis-remediation-request')).toBeNull());
    expect(sent()).toEqual(['d1', 'd2'].map((deviceId) => ({ deviceId, baselineId: 'b1', checkIds: ['1.1'], action: 'apply', reason: 'audit' })));
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: expect.stringContaining('requested for 2 devices. They wait for approval') });
    expect(onMutate).toHaveBeenCalledTimes(1);
  });

  it('keeps the devices that were refused, with the reason, and never asks twice for the others', async () => {
    let refuse = true;
    serve({ remediate: ({ deviceId }) => (deviceId === 'd2' && refuse ? answer({ error: 'Check is not failing' }, 400) : stored()) });
    const question = await openRequest();
    fireEvent.change(within(question).getByLabelText('Reason (optional)'), { target: { value: 'audit' } });
    await confirm();
    expect(await screen.findByTestId('cis-remediation-request-refused')).toHaveTextContent('host-2: Check is not failing');
    expect(showToast).toHaveBeenLastCalledWith({ type: 'warning', message: 'Remediation of 1.1 requested for 1 of 2 devices.' });
    expect(within(question).getByLabelText('Reason (optional)')).toHaveValue('audit');
    refuse = false;
    await confirm();
    await waitFor(() => expect(screen.queryByTestId('cis-remediation-request')).toBeNull());
    expect(sent().map(({ deviceId }) => deviceId)).toEqual(['d1', 'd2', 'd2']);
  });

  it('stops at once when the session has no second factor, and says what to do', async () => {
    serve({ remediate: () => answer({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403) });
    await openRequest();
    await confirm();
    expect(await screen.findByTestId('cis-remediation-request-refused')).toHaveTextContent('Sign out and sign in again with MFA');
    expect(sent()).toHaveLength(1);
    expect(onMutate).not.toHaveBeenCalled();
  });

  it('stays open with its text while the page reads again', async () => {
    const view = render(drawer('1.1'));
    const table = await screen.findByTestId('cis-check-devices-table');
    fireEvent.click(await within(table).findByRole('checkbox', { name: /select all/i }));
    fireEvent.click(await screen.findByTestId('cis-check-devices-bulk-action-cis-remediation-request'));
    fireEvent.change(await screen.findByLabelText('Reason (optional)'), { target: { value: 'audit' } });
    serve({ baselines: () => new Promise(() => {}), results: () => answer({}, 500) });
    await act(async () => view.rerender(drawer('1.1', 1)));
    expect(screen.getByLabelText('Reason (optional)')).toHaveValue('audit');
    expect(screen.getByRole('dialog', { name: 'Servers L1', hidden: true })).toBeInTheDocument();
  });

  it('says when the baseline it shows could not be read again', async () => {
    const view = render(drawer());
    await screen.findByTestId('cis-baseline-facts');
    serve({ baselines: () => answer({}, 500) });
    view.rerender(drawer(null, 1));
    expect(await screen.findByTestId('cis-baseline-drawer-stale')).toBeInTheDocument();
    expect(screen.getByTestId('cis-baseline-facts')).toBeInTheDocument();
  });

  it('asks before typed text is thrown away', async () => {
    const question = await openRequest();
    fireEvent.change(within(question).getByLabelText('Reason (optional)'), { target: { value: 'audit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('cis-remediation-request')).toBeInTheDocument();
    expect(await screen.findByText(/discard/i, { selector: 'h1,h2,h3' })).toBeInTheDocument();
    expect(sent()).toEqual([]);
  });

  it('opens nothing when no device fails the check of a link any more', async () => {
    render(drawer('7.7'));
    expect(await screen.findByTestId('cis-check-none')).toHaveTextContent('No device in these results fails this check.');
  });

  it.each([
    ['the network fails', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['the server breaks off', () => answer({}, 502)],
  ])('stops when %s, and never asks again for the device whose request may be stored', async (_name, broken) => {
    serve({ remediate: broken });
    await openRequest();
    await confirm();
    const notice = await screen.findByTestId('cis-remediation-request-refused');
    expect(notice).toHaveTextContent('No confirmation came for host-1. The request may be stored: look at the Remediations tab before you ask again.');
    expect(notice).toHaveTextContent('1 device was not tried.');
    expect(sent()).toHaveLength(1);
    // The counts are read again: the request may be there.
    expect(onMutate).toHaveBeenCalledTimes(1);
    serve({ remediate: () => stored() });
    await confirm();
    await waitFor(() => expect(sent().map(({ deviceId }) => deviceId)).toEqual(['d1', 'd2']));
    // It stays open for the device without an answer, with nothing left to send.
    await waitFor(() => expect(screen.getByTestId('cis-remediation-request-confirm')).toHaveAttribute('aria-disabled', 'true'));
    expect(screen.getByTestId('cis-remediation-request-refused')).toHaveTextContent('No confirmation came for host-1.');
  });

  it('leaves an ended session to the sign-in', async () => {
    serve({ remediate: () => answer({ error: 'Unauthorized' }, 401) });
    await openRequest();
    await confirm();
    await waitFor(() => expect(sent()).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('cis-remediation-request-confirm')).not.toHaveAttribute('aria-disabled', 'true'));
    expect(showToast).not.toHaveBeenCalled();
    expect(screen.queryByTestId('cis-remediation-request-refused')).toBeNull();
  });

  it('names every device and every refusal, however many, in lists that scroll', async () => {
    serve({
      results: () => page(Array.from({ length: 12 }, (_, i) => result(i + 1, [fail('1.1', 'low')]))),
      remediate: () => answer({ error: 'Check is not failing' }, 400),
    });
    await openRequest();
    expect(within(screen.getByTestId('cis-remediation-request-devices')).getAllByRole('listitem')).toHaveLength(12);
    await confirm();
    const refused = await screen.findByTestId('cis-remediation-request-refused');
    expect(within(refused).getAllByRole('listitem')).toHaveLength(12);
    expect(refused).toHaveTextContent('host-11: Check is not failing');
    // They scroll in a height of their own, above the buttons, and the keyboard reaches them.
    const lists = screen.getByTestId('cis-remediation-request-lists');
    expect(lists).toContainElement(refused);
    expect(lists.className).toMatch(/\bmax-h-\S+ .*\boverflow-y-auto\b/);
    expect(lists).toHaveAttribute('tabindex', '0');
    expect(sent()).toHaveLength(12);
  });

  it('says that waiting requests are not known only after the read failed', async () => {
    let reply: (response: Response) => void = () => {};
    serve({ requests: () => new Promise((resolve) => { reply = resolve; }) });
    await openRequest();
    expect(screen.queryByTestId('cis-remediation-request-waiting')).toBeNull();
    serve({ requests: () => answer({}, 500) });
    await act(async () => reply(answer({}, 500)));
    expect(await screen.findByTestId('cis-remediation-request-waiting')).toHaveTextContent('It is not known');
  });

  it('keeps the baseline that the request was opened for', async () => {
    serve({ baselines: () => page([BASELINE, { ...BASELINE, id: 'b2', name: 'Other' }]), remediate: () => stored() });
    const view = render(drawer('1.1'));
    const table = await screen.findByTestId('cis-check-devices-table');
    fireEvent.click(await within(table).findByRole('checkbox', { name: /select all/i }));
    fireEvent.click(await screen.findByTestId('cis-check-devices-bulk-action-cis-remediation-request'));
    await screen.findByTestId('cis-remediation-request');
    view.rerender(<CisBaselineDrawer baselineId="b2" checkId="1.1" refreshKey={0} onCheck={onCheck} onClose={onClose} onMutate={onMutate} />);
    await confirm();
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent().map(({ baselineId }) => baselineId)).toEqual(['b1', 'b1']);
  });

  it('tells the page about typed text, so that Back or a link asks first', async () => {
    const register = vi.fn();
    render(<UnsavedFormsContext.Provider value={register}>{drawer('1.1')}</UnsavedFormsContext.Provider>);
    const table = await screen.findByTestId('cis-check-devices-table');
    fireEvent.click(await within(table).findByRole('checkbox', { name: /select all/i }));
    fireEvent.click(await screen.findByTestId('cis-check-devices-bulk-action-cis-remediation-request'));
    fireEvent.change(await screen.findByLabelText('Reason (optional)'), { target: { value: 'audit' } });
    expect(register).toHaveBeenLastCalledWith(expect.any(String), true);
  });

  it('leaves out a device whose request already waits, and says so', async () => {
    // Another check, with this one in its id, is not this check.
    serve({ requests: () => page([{ deviceId: 'd2', checkId: '1.1' }, { deviceId: 'd1', checkId: '1.1.1' }]), remediate: stored });
    const question = await openRequest();
    expect(await within(question).findByTestId('cis-remediation-request-left-out')).toHaveTextContent('host-2: A request for this check already waits for approval.');
    expect(screen.getByTestId('cis-remediation-request-devices')).not.toHaveTextContent('host-2');
    expect(question).toHaveTextContent('1 device');
    await confirm();
    await waitFor(() => expect(screen.queryByTestId('cis-remediation-request')).toBeNull());
    expect(sent().map(({ deviceId }) => deviceId)).toEqual(['d1']);
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: expect.stringContaining('requested for 1 device.') });
  });

  it('sends nothing when every device already waits', async () => {
    serve({ requests: () => page([{ deviceId: 'd1', checkId: '1.1' }, { deviceId: 'd2', checkId: '1.1' }]), remediate: stored });
    const question = await openRequest();
    await within(question).findByTestId('cis-remediation-request-left-out');
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(confirmButton());
    expect(sent()).toEqual([]);
  });

  it('waits until it is read whether a request waits, and lets the person decide when that is not known', async () => {
    let reply: (response: Response) => void = () => {};
    serve({ requests: () => new Promise((resolve) => { reply = resolve; }), remediate: stored });
    await openRequest();
    expect(confirmButton()).toHaveAttribute('aria-disabled', 'true');
    await act(async () => reply(answer({}, 500)));
    expect(await screen.findByTestId('cis-remediation-request-waiting')).toHaveTextContent('It is not known');
    await confirm();
    await waitFor(() => expect(sent()).toHaveLength(2));
  });

  it.each([
    ['an empty answer', () => answer(null)],
    ['an answer without the id of the request', () => answer({ actionIds: [] }, 201)],
  ])('does not count %s as a stored request', async (_name, remediate) => {
    serve({ remediate });
    await openRequest();
    await confirm();
    expect(await screen.findByTestId('cis-remediation-request-refused')).toHaveTextContent('No confirmation came for host-1. The request may be stored');
    expect(sent()).toHaveLength(1);
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(onMutate).toHaveBeenCalledTimes(1);
  });

  const mac = () => {
    const other = result(2, [fail('1.1', 'low')]);
    return { ...other, device: { ...other.device, osType: 'macos' } };
  };

  it('offers no request for a device of another operating system, and says why', async () => {
    serve({ results: () => page([result(1, [fail('1.1', 'low')]), mac()]), remediate: stored });
    render(drawer('1.1'));
    const table = await screen.findByTestId('cis-check-devices-table');
    await within(table).findByText('host-2');
    const [first, second] = within(table).getAllByRole('button', { name: /Request remediation/ });
    expect(first).not.toHaveAttribute('aria-disabled', 'true');
    expect(second).toHaveAttribute('aria-disabled', 'true');
    expect(second).toHaveAccessibleDescription('This baseline is for another operating system.');
    fireEvent.click(second!);
    expect(screen.queryByTestId('cis-remediation-request')).toBeNull();
  });

  it('leaves a device of another operating system out of a request for several, and says why', async () => {
    serve({ results: () => page([result(1, [fail('1.1', 'low')]), mac()]), remediate: stored });
    const question = await openRequest();
    expect(within(question).getByTestId('cis-remediation-request-left-out')).toHaveTextContent('host-2: This baseline is for another operating system.');
    await confirm();
    await waitFor(() => expect(screen.queryByTestId('cis-remediation-request')).toBeNull());
    expect(sent().map(({ deviceId }) => deviceId)).toEqual(['d1']);
  });

  it.each([
    ['another organization', { orgId: 'org-2' }],
    ['another partner', { orgId: null, partnerId: 'p2' }],
  ])('offers no request under a baseline of %s, and says why', async (_name, owner) => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme', partnerId: 'p1' }] } as never);
    serve({ baselines: () => page([{ ...BASELINE, ...owner }]) });
    render(drawer('1.1'));
    const table = await screen.findByTestId('cis-check-devices-table');
    fireEvent.click(await within(table).findByRole('checkbox', { name: /select all/i }));
    const bulk = await screen.findByTestId('cis-check-devices-bulk-action-cis-remediation-request');
    expect(bulk).toHaveAttribute('aria-disabled', 'true');
    expect(bulk).toHaveAccessibleDescription('This baseline does not apply to the organization of the device.');
  });

  it('offers the request under a baseline of all organizations of the partner', async () => {
    useOrgStore.setState({ organizations: [{ id: 'org-1', name: 'Acme', partnerId: 'p1' }] } as never);
    serve({ baselines: () => page([{ ...BASELINE, orgId: null, partnerId: 'p1' }]), remediate: stored });
    await openRequest();
    await confirm();
    await waitFor(() => expect(sent()).toHaveLength(2));
  });

  it('closes when the organization changes, and does not come back with it', async () => {
    const question = await openRequest();
    fireEvent.change(within(question).getByLabelText('Reason (optional)'), { target: { value: 'audit' } });
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    expect(screen.queryByTestId('cis-remediation-request')).toBeNull();
    act(() => useOrgStore.setState({ currentOrgId: 'org-1' } as never));
    expect(screen.queryByTestId('cis-remediation-request')).toBeNull();
  });

  it('asks for no further device after the organization changed, and says how many were asked for', async () => {
    let reply: (response: Response) => void = () => {};
    serve({ remediate: () => new Promise((resolve) => { reply = resolve; }) });
    await openRequest();
    await confirm();
    await waitFor(() => expect(sent()).toHaveLength(1));
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' } as never));
    await act(async () => reply(stored()));
    expect(sent()).toHaveLength(1);
    expect(showToast).toHaveBeenLastCalledWith({ type: 'warning', message: 'Remediation of 1.1 requested for 1 of 2 devices.' });
  });

  it('shows a schedule without a value as the server runs it', async () => {
    serve({ baselines: () => page([{ ...BASELINE, scanSchedule: null }]) });
    render(drawer());
    expect(await screen.findByTestId('cis-baseline-facts')).toHaveTextContent('Every 24h');
  });
});
