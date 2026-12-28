import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { screen } from './desktopTestUtils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BaselineApplyTab from './BaselineApplyTab';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';

const showToast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast }));
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (state: { currentOrgId: string; organizations: never[] }) => unknown) =>
    selector({ currentOrgId: 'org-1', organizations: [] }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const response = (payload: unknown): Response => ({
  ok: true,
  status: 200,
  json: vi.fn().mockResolvedValue(payload),
}) as unknown as Response;

/** Presses Execute and says yes. */
async function execute() {
  fireEvent.click(await screen.findByRole('button', { name: 'Execute' }));
  const confirm = await screen.findByTestId('baseline-execute-confirm');
  await waitFor(() => expect(confirm).toBeEnabled());
  fireEvent.click(confirm);
}

describe('BaselineApplyTab device options', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith('/devices/options?')) return response({
        data: [{ id: 'device-1', hostname: 'zzz-baseline-device', displayName: null, osType: 'linux', status: 'online', siteId: null, siteName: null }],
        page: { nextCursor: null, returned: 1, total: 1, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      });
      if (url.startsWith('/audit-baselines/apply-requests?')) return response({ data: [] });
      return response({ data: [] });
    });
  });

  it('loads an org- and OS-scoped server option page without using the general devices reader', async () => {
    render(<BaselineApplyTab baseline={{
      id: 'baseline-1', orgId: 'org-1', name: 'Linux baseline', osType: 'linux',
      profile: 'cis_l1', settings: {}, isActive: true, createdBy: null,
      createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    }} />);

    expect(await screen.findByText('zzz-baseline-device')).toBeInTheDocument();
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => {
      const url = String(input);
      return url.startsWith('/devices/options?') && url.includes('orgId=org-1') && url.includes('osType=linux');
    })).toBe(true));
    expect(fetchMock.mock.calls.some(([input]) => /^\/devices(?:\?|$)/.test(String(input)))).toBe(false);
  });

  it('links each skipped device in the preview to its record', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/audit-baselines/apply'
        ? response({ skipped: [{ deviceId: 'device-1', hostname: 'zzz-baseline-device', reason: 'OS mismatch (linux)' }] })
        : base(input, init));
    render(<BaselineApplyTab baseline={{
      id: 'baseline-1', orgId: 'org-1', name: 'Windows baseline', osType: 'windows',
      profile: 'cis_l1', settings: {}, isActive: true, createdBy: null,
      createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    }} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /zzz-baseline-device/ }));
    fireEvent.click(screen.getByRole('button', { name: /preview changes/i }));

    expect(await screen.findByRole('link', { name: 'zzz-baseline-device' })).toHaveAttribute('href', '/devices/device-1');
  });

  it('names a skipped device by its display name, else its hostname (#14589)', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/audit-baselines/apply'
        ? response({ skipped: [
          { deviceId: 'device-1', hostname: 'zzz-baseline-device', displayName: 'Front desk', reason: 'OS mismatch (linux)' },
          { deviceId: 'device-2', hostname: 'other-host', displayName: null, reason: 'OS mismatch (linux)' },
        ] })
        : base(input, init));
    render(<BaselineApplyTab baseline={{
      id: 'baseline-1', orgId: 'org-1', name: 'Windows baseline', osType: 'windows',
      profile: 'cis_l1', settings: {}, isActive: true, createdBy: null,
      createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    }} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /zzz-baseline-device/ }));
    fireEvent.click(screen.getByRole('button', { name: /preview changes/i }));

    expect(await screen.findByRole('link', { name: 'Front desk' })).toHaveAttribute('href', '/devices/device-1');
    // The second line carries its text as a title; the device picker's row does not.
    expect(screen.getByTitle('zzz-baseline-device')).toHaveTextContent('zzz-baseline-device');
    expect(screen.getByRole('link', { name: 'other-host' })).toHaveAttribute('href', '/devices/device-2');
  });

  it('the Approval step opens the requests made before; Preview is no button until there is one', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).startsWith('/audit-baselines/apply-requests?')
        ? response({ data: [{
          id: 'approval-1', orgId: 'org-9', baselineId: 'baseline-1', requestedBy: 'user-2', approvedBy: null, status: 'consumed',
          requestPayload: { deviceIds: ['device-1'] }, expiresAt: '2099-01-01T00:00:00.000Z', approvedAt: null, consumedAt: null,
          createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
        }] })
        : base(input, init));
    render(<BaselineApplyTab baseline={{
      id: 'baseline-1', orgId: 'org-9', name: 'Windows baseline', osType: 'windows',
      profile: 'cis_l1', settings: {}, isActive: true, createdBy: null,
      createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    }} />);
    await screen.findByText('zzz-baseline-device');
    expect(screen.queryByRole('button', { name: '2. Preview' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '3. Approval' }));
    expect(await screen.findByTestId('apply-request-requester-approval-1')).toBeInTheDocument();
    // The requests and devices of the baseline's own organization, not of the one in the header (org-1).
    const read = fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => /apply-requests\?|devices\/options\?/.test(url));
    expect(read.every((url) => url.includes('orgId=org-9'))).toBe(true);
  });

  it('an edit of the baseline takes the preview away and reads the requests again', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input) === '/audit-baselines/apply' ? response({ skipped: [] }) : base(input, init)));
    const edited = (over: object) => ({
      id: 'baseline-1', orgId: 'org-1', name: 'B', osType: 'windows' as const, profile: 'cis_l1' as const, settings: {}, isActive: true,
      createdBy: null, createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z', ...over,
    });
    const requestReads = () => fetchMock.mock.calls.filter(([input]) => String(input).includes('/apply-requests?')).length;
    const { rerender } = render(<BaselineApplyTab baseline={edited({})} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: /zzz-baseline-device/ }));
    fireEvent.click(screen.getByRole('button', { name: /preview changes/i }));
    expect(await screen.findByRole('button', { name: 'Request Approval' })).toBeInTheDocument();
    const before = requestReads();
    rerender(<BaselineApplyTab baseline={edited({ osType: 'linux', updatedAt: '2026-08-25T00:00:00.000Z' })} />);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Request Approval' })).toBeNull());
    await waitFor(() => expect(requestReads()).toBe(before + 1));
    expect(await screen.findByText(/^0 of/)).toBeInTheDocument();
  });

  it('says apply is Windows only on a non-Windows baseline, disables Preview and sends nothing', async () => {
    render(<BaselineApplyTab baseline={{
      id: 'baseline-1', orgId: 'org-1', name: 'Linux baseline', osType: 'linux',
      profile: 'cis_l1', settings: {}, isActive: true, createdBy: null,
      createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    }} />);

    const notice = await screen.findByText(/only available for Windows baselines/i);
    const preview = screen.getByRole('button', { name: /preview changes/i });
    expect(preview).toBeDisabled();
    expect(preview).toHaveAttribute('aria-describedby', notice.parentElement!.id);
    fireEvent.click(preview);
    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/audit-baselines/apply')).toBe(false);
  });

  it('shows no Windows-only notice on a Windows baseline', async () => {
    render(<BaselineApplyTab baseline={{
      id: 'baseline-1', orgId: 'org-1', name: 'Windows baseline', osType: 'windows',
      profile: 'cis_l1', settings: {}, isActive: true, createdBy: null,
      createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    }} />);
    await screen.findByRole('button', { name: /preview changes/i });
    expect(screen.queryByText(/only available for Windows baselines/i)).toBeNull();
    expect(screen.getByRole('button', { name: /preview changes/i })).not.toHaveAttribute('aria-describedby');
  });
});

describe('BaselineApplyTab request baseline state', () => {
  const recordedSettings = { 'auditpol:Logon': 'Success and Failure', 'auditpol:Account Lockout': 'Failure' };
  const request = (over: Record<string, unknown>) => ({
    id: 'approval-1', orgId: 'org-1', baselineId: 'baseline-1', baselineName: 'Windows audit',
    requestedBy: 'user-2', approvedBy: null, status: 'pending',
    requestPayload: {
      baselineId: 'baseline-1', deviceIds: ['device-1'], eligibleDeviceIds: ['device-1'],
      baselineDigest: 'a'.repeat(64),
      baselineSnapshot: { name: 'Windows audit', osType: 'windows', profile: 'custom', settings: recordedSettings },
    },
    expiresAt: '2099-01-01T00:00:00.000Z', approvedAt: null, consumedAt: null,
    createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z',
    baselineMatch: 'matches',
    ...over,
  });

  function serve(rows: unknown[]) {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input) => {
      if (String(input).startsWith('/audit-baselines/apply-requests?')) return response({ data: rows });
      return response({ data: [] });
    });
  }

  it('shows the approver the settings the request recorded', async () => {
    serve([request({})]);
    render(<BaselineApplyTab mode="approvals-only" />);
    const settings = await screen.findByTestId('apply-request-settings-approval-1');
    expect(within(settings).getByText('auditpol:Logon')).toBeInTheDocument();
    expect(within(settings).getByText('Success and Failure')).toBeInTheDocument();
    expect(within(settings).getByText('auditpol:Account Lockout')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /approve/i })).toBeInTheDocument();
    expect(screen.queryByTestId('apply-request-baseline-changed-approval-1')).not.toBeInTheDocument();
  });

  it('shows the approver the recorded operating system and profile too', async () => {
    serve([request({})]);
    render(<BaselineApplyTab mode="approvals-only" />);
    const settings = await screen.findByTestId('apply-request-settings-approval-1');
    const target = within(settings).getByTestId('apply-request-target-approval-1');
    expect(target).toHaveTextContent('windows');
    expect(target).toHaveTextContent('custom');
  });

  it('marks a pending request whose baseline changed and offers no approve', async () => {
    serve([request({ baselineMatch: 'changed' })]);
    render(<BaselineApplyTab mode="approvals-only" />);
    const notice = await screen.findByTestId('apply-request-baseline-changed-approval-1');
    expect(notice).toHaveTextContent(/baseline has changed/i);
    expect(notice).toHaveTextContent(/new request/i);
    expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reject/i })).toBeInTheDocument();
  });

  it('marks an approved request whose baseline changed and offers no execute', async () => {
    serve([request({ status: 'approved', approvedBy: 'user-3', approvedAt: '2026-08-24T01:00:00.000Z', baselineMatch: 'changed' })]);
    render(<BaselineApplyTab mode="approvals-only" />);
    expect(await screen.findByTestId('apply-request-baseline-changed-approval-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /execute/i })).not.toBeInTheDocument();
  });

  it('marks a request that recorded no baseline settings and offers no approve', async () => {
    serve([request({ baselineMatch: 'not_recorded', requestPayload: { baselineId: 'baseline-1', deviceIds: ['device-1'] } })]);
    render(<BaselineApplyTab mode="approvals-only" />);
    const notice = await screen.findByTestId('apply-request-baseline-changed-approval-1');
    expect(notice).toHaveTextContent(/new request/i);
    expect(screen.queryByRole('button', { name: /approve/i })).not.toBeInTheDocument();
  });
});

describe('BaselineApplyTab says what Approve, Reject and Execute did', () => {
  const row = (status: string) => ({
    id: 'approval-1', orgId: 'org-1', baselineId: 'baseline-1', baselineName: 'Windows audit',
    requestedBy: 'user-2', approvedBy: null, status,
    requestPayload: { baselineId: 'baseline-1', deviceIds: ['d1', 'd2', 'd3'], eligibleDeviceIds: ['d1', 'd2', 'd3'], baselineDigest: 'a'.repeat(64) },
    expiresAt: '2099-01-01T00:00:00.000Z', approvedAt: null, consumedAt: null,
    createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z', baselineMatch: 'matches',
  });
  const refused = (status: number, payload: unknown) =>
    ({ ok: false, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
  const listReads = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/audit-baselines/apply-requests?')).length;

  async function press(status: string, name: RegExp, answer: Response) {
    showToast.mockReset();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input, init) =>
      (init as RequestInit | undefined)?.method === 'POST' ? answer : response({ data: [row(status)] }));
    render(<BaselineApplyTab mode="approvals-only" />);
    if (name.test('execute')) await execute();
    else fireEvent.click(await screen.findByRole('button', { name }));
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    return showToast.mock.calls[0]![0] as { type: string; message: string; detail?: string };
  }

  it.each([
    [/approve/i, /approved/i],
    [/reject/i, /rejected/i],
  ])('%s is confirmed', async (button, message) => {
    const toast = await press('pending', button, response({ data: {} }));
    expect(toast.type).toBe('success');
    expect(toast.message).toMatch(message);
    await waitFor(() => expect(listReads()).toBe(2));
  });

  it('Execute counts the devices asked, left out and failed from the answer', async () => {
    const toast = await press('approved', /execute/i, response({
      queued: [{ deviceId: 'd1', commandId: 'c1' }],
      skipped: [{ deviceId: 'd2', hostname: 'h2', reason: 'OS mismatch (linux)' }],
      failed: [{ deviceId: 'd3', error: 'Device is offline' }],
    }));
    expect(toast.type).toBe('warning');
    expect(toast.message).toMatch(/asked to apply the baseline: 1.*left out: 1.*failed: 1/i);
    expect(toast.detail).toContain('Device is offline');
  });

  it('Execute is a success when every device was asked', async () => {
    const toast = await press('approved', /execute/i, response({
      queued: [{ deviceId: 'd1' }, { deviceId: 'd2' }, { deviceId: 'd3' }], skipped: [], failed: [],
    }));
    expect(toast.type).toBe('success');
    expect(toast.message).toMatch(/asked to apply the baseline: 3.*left out: 0.*failed: 0/i);
  });

  it('Execute does not claim success when no device was asked', async () => {
    const toast = await press('approved', /execute/i, response({ queued: [], skipped: [], failed: [{ deviceId: 'd1', error: 'x' }] }));
    expect(toast.type).toBe('warning');
    expect(toast.message).toMatch(/no device was asked/i);
  });

  it('Execute says that the counts are not known when the answer has none', async () => {
    const toast = await press('approved', /execute/i, response({}));
    expect(toast.type).toBe('warning');
    expect(toast.message).toMatch(/does not say how many devices/i);
  });

  it('a refusal is shown, and a request someone else already decided is read again', async () => {
    const toast = await press('approved', /execute/i, refused(409, { error: 'Apply approval request has already been consumed' }));
    expect(toast).toMatchObject({ type: 'error', message: 'Apply approval request has already been consumed' });
    expect(await screen.findByText('Apply approval request has already been consumed')).toBeInTheDocument();
    await waitFor(() => expect(listReads()).toBe(2));
  });

  it('Execute is off while its request runs, so it is sent once', async () => {
    let finish!: (r: Response) => void;
    showToast.mockReset();
    fetchMock.mockReset();
    fetchMock.mockImplementation((_input, init) =>
      (init as RequestInit | undefined)?.method === 'POST'
        ? new Promise<Response>((resolve) => { finish = resolve; })
        : Promise.resolve(response({ data: [row('approved')] })));
    render(<BaselineApplyTab mode="approvals-only" />);
    const button = await screen.findByRole('button', { name: /execute/i });
    await execute();
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.click(button);
    expect(fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toHaveLength(1);
    expect(showToast).not.toHaveBeenCalled();
    finish(response({ queued: [{ deviceId: 'd1' }], skipped: [], failed: [] }));
    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: /execute/i })).toBeEnabled());
  });
});

describe('BaselineApplyTab: who and what a request is for', () => {
  const D1 = '11111111-1111-4111-8111-111111111111';
  const D2 = '22222222-2222-4222-8222-222222222222';
  const GONE = '33333333-3333-4333-8333-333333333333';
  const row = (status: string, over: Record<string, unknown> = {}) => ({
    id: 'approval-1', orgId: 'org-1', baselineId: 'baseline-1', baselineName: 'Windows audit',
    requestedBy: 'user-2', approvedBy: null, status, requestPayload: { deviceIds: [D1, D2, GONE] },
    expiresAt: '2099-01-01T00:00:00.000Z', approvedAt: null, consumedAt: null,
    createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z', baselineMatch: 'matches', ...over,
  });
  const option = (id: string, hostname: string, displayName: string | null) =>
    ({ id, hostname, displayName, osType: 'windows', status: 'online', siteId: null, siteName: null });
  const signIn = (id: string, ...permissions: Array<{ resource: string; action: string }>) =>
    useAuthStore.setState({ user: { id, name: 'Me', permissions } } as never);
  const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

  function serve(rows: unknown[]) {
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if ((init as RequestInit | undefined)?.method === 'POST') return response({ queued: [], skipped: [], failed: [] });
      if (url.startsWith('/audit-baselines/apply-requests?')) return response({ data: rows });
      if (url === '/users/user-2') return response({ id: 'user-2', name: 'Robin Requester', email: 'robin@example.test' });
      // The endpoint also answers a device of its own list, which is not part of the request.
      if (url.startsWith('/devices/options?')) return response({
        data: [option(D1, 'pc-01', 'Front desk'), option(D2, 'pc-02', null), option('other', 'pc-99', null)],
        page: { nextCursor: null, returned: 3, total: 3, hasMore: false, observedAt: '2026-08-24T00:00:00.000Z' },
      });
      return response({ data: [] });
    });
  }

  it('offers no decision and no Execute without the permission for devices', async () => {
    signIn('user-1', { resource: 'audit', action: 'read' });
    serve([row('pending'), row('approved', { id: 'approval-2' })]);
    render(<BaselineApplyTab mode="approvals-only" />);
    await screen.findByTestId('apply-request-requester-approval-2');
    expect(screen.queryByRole('button', { name: /approve|reject|execute/i })).toBeNull();
  });

  it('asks before Execute, with the number and the names of the devices, and sends nothing on Cancel', async () => {
    signIn('user-1', { resource: 'devices', action: 'write' });
    serve([row('approved')]);
    render(<BaselineApplyTab mode="approvals-only" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Execute' }));
    const dialog = await screen.findByTestId('baseline-execute-dialog');
    expect(dialog).toHaveTextContent('3 devices');
    expect(dialog).toHaveTextContent('Windows audit');
    expect(await within(dialog).findByText('Front desk')).toBeInTheDocument();
    expect(within(dialog).getByText('pc-02')).toBeInTheDocument();
    expect(within(dialog).queryByText('pc-99')).toBeNull();
    expect(dialog).toHaveTextContent('1 more device');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('baseline-execute-dialog')).toBeNull();
    expect(posts()).toHaveLength(0);

    await execute();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String((posts()[0]![1] as RequestInit).body))).toMatchObject({ approvalRequestId: 'approval-1', deviceIds: [D1, D2, GONE] });
  });

  it('shows the approver the devices and who asked', async () => {
    signIn('user-1', { resource: 'users', action: 'read' });
    serve([row('pending')]);
    render(<BaselineApplyTab mode="approvals-only" />);
    expect(await within(await screen.findByTestId('apply-request-devices-approval-1')).findByText('Front desk')).toBeInTheDocument();
    expect(await screen.findByText('Robin Requester')).toBeInTheDocument();
  });

  it('reads no user without users:read, and says that the name is missing', async () => {
    signIn('user-1');
    serve([row('pending')]);
    render(<BaselineApplyTab mode="approvals-only" />);
    expect(await screen.findByTestId('apply-request-requester-approval-1')).toHaveTextContent('Another user (name not available)');
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/users/'))).toBe(false);
  });

  it('does not offer to approve a request of one\'s own, and says who can; Reject stays', async () => {
    signIn('user-2', { resource: 'devices', action: 'write' });
    serve([row('pending'), row('pending', { id: 'approval-2', requestedBy: 'user-7' })]);
    render(<BaselineApplyTab mode="approvals-only" />);
    const note = await screen.findByTestId('apply-request-own-approval-1');
    expect(note).toHaveTextContent('Somebody else has to approve your request.');
    const own = within(note.closest('tr')!);
    expect(own.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(own.getByRole('button', { name: 'Reject' })).toBeEnabled();
    // The one of another person has both.
    expect(screen.queryByTestId('apply-request-own-approval-2')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1);
  });

  it('calls the own request that', async () => {
    signIn('user-2', { resource: 'users', action: 'read' });
    serve([row('pending')]);
    render(<BaselineApplyTab mode="approvals-only" />);
    expect(await screen.findByTestId('apply-request-requester-approval-1')).toHaveTextContent('You');
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/users/'))).toBe(false);
  });
});

describe('BaselineApplyTab list of all requests', () => {
  const request = (id: string, over: Record<string, unknown> = {}) => ({
    id, orgId: 'org-1', baselineId: `${id}-baseline`, baselineName: `Baseline ${id}`,
    requestedBy: 'user-2', approvedBy: null, status: 'pending',
    requestPayload: { deviceIds: ['d1'] },
    expiresAt: '2099-01-01T00:00:00.000Z', approvedAt: null, consumedAt: null,
    createdAt: '2026-08-24T00:00:00.000Z', updatedAt: '2026-08-24T00:00:00.000Z', baselineMatch: 'matches', ...over,
  });
  const names = () => screen.getAllByRole('link').map((link) => link.textContent);

  const serve = (...rows: unknown[]) => fetchMock.mockImplementation(async (input) =>
    response({ data: String(input).startsWith('/audit-baselines/apply-requests?') ? rows : [] }));

  beforeEach(() => {
    window.location.hash = '#approvals';
    // May approve and execute: otherwise no button is drawn, whatever the status.
    useAuthStore.setState({ user: { id: 'me', name: 'Me', permissions: [{ resource: 'devices', action: 'write' }, { resource: 'users', action: 'read' }] } } as never);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input) => response({
      data: String(input).startsWith('/audit-baselines/apply-requests?')
        ? [
            request('b', { requestPayload: { deviceIds: ['d1', 'd2', 'd3'] } }),
            request('c', { expiresAt: '2020-01-01T00:00:00.000Z' }),
            request('a', { status: 'rejected' }),
            request('e', { status: 'approved' }),
            request('d', { status: 'approved', expiresAt: '2020-01-01T00:00:00.000Z' }),
          ]
        : [],
    }));
  });

  it('calls a request that ran out Expired, and lists it under that status, not under Pending', async () => {
    render(<BaselineApplyTab mode="approvals-only" />);
    const status = await screen.findByTestId('baseline-approvals-filter-status');
    fireEvent.change(status, { target: { value: 'pending' } });
    expect(names()).toEqual(['Baseline b']);
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    fireEvent.change(status, { target: { value: 'approved' } });
    expect(names()).toEqual(['Baseline e']);
    expect(screen.getByRole('button', { name: 'Execute' })).toBeInTheDocument();
    fireEvent.change(status, { target: { value: 'expired' } });
    expect(names()).toEqual(['Baseline c', 'Baseline d']);
    // The server refuses every one of these for a request that ran out.
    expect(screen.queryByRole('button', { name: /Execute|Approve|Reject/ })).toBeNull();
    expect(within(screen.getByRole('table')).queryByText('Pending')).toBeNull();
    expect(window.location.hash).toBe('#approvals&status=expired');
  });

  it('sorts by the number of devices and by baseline', async () => {
    render(<BaselineApplyTab mode="approvals-only" />);
    fireEvent.click(await screen.findByTestId('baseline-approvals-table-sort-baseline'));
    expect(names()).toEqual(['Baseline a', 'Baseline b', 'Baseline c', 'Baseline d', 'Baseline e']);
    fireEvent.click(screen.getByTestId('baseline-approvals-table-sort-devices'));
    fireEvent.click(screen.getByTestId('baseline-approvals-table-sort-devices'));
    expect(names()[0]).toBe('Baseline b');
  });

  it('opens a shared search, and says when nothing matches it', async () => {
    window.location.hash = '#approvals&q=nothing-like-this';
    render(<BaselineApplyTab mode="approvals-only" />);
    fireEvent.click(await screen.findByTestId('baseline-approvals-no-match-clear-filters'));
    expect(names()).toHaveLength(5);
    // One organization is in view: its name is nothing to search by.
    expect(screen.getByRole('textbox', { name: 'Search baseline or person' })).toBeInTheDocument();
  });

  it('sorts by when a request was made', async () => {
    serve(
      request('b', { createdAt: '2026-08-02T00:00:00.000Z' }),
      request('c', { createdAt: '2026-08-10T00:00:00.000Z' }),
      request('a', { createdAt: '2026-08-01T00:00:00.000Z' }),
    );
    render(<BaselineApplyTab mode="approvals-only" />);
    fireEvent.click(await screen.findByTestId('baseline-approvals-table-sort-created'));
    expect(names()).toEqual(['Baseline a', 'Baseline b', 'Baseline c']);
    fireEvent.click(screen.getByTestId('baseline-approvals-table-sort-created'));
    expect(names()).toEqual(['Baseline c', 'Baseline b', 'Baseline a']);
  });

  it('finds the requests of a person by name', async () => {
    window.location.hash = '#approvals&q=dana';
    fetchMock.mockImplementation(async (input) => {
      if (String(input).startsWith('/users/user-7')) return response({ id: 'user-7', name: 'Dana Fox' });
      return response({ data: String(input).startsWith('/audit-baselines/apply-requests?') ? [request('b'), request('c', { requestedBy: 'user-7' })] : [] });
    });
    render(<BaselineApplyTab mode="approvals-only" />);
    await waitFor(() => expect(names()).toEqual(['Baseline c']));
  });

  it('a request that ran out looks the same whether or not the server has marked it', async () => {
    const over = { expiresAt: '2020-01-01T00:00:00.000Z', baselineMatch: 'changed' };
    serve(request('b', { ...over, status: 'pending' }), request('c', { ...over, status: 'expired' }));
    render(<BaselineApplyTab mode="approvals-only" />);
    await screen.findByRole('link', { name: 'Baseline b' });
    for (const id of ['b', 'c']) {
      expect(screen.queryByTestId(`apply-request-baseline-changed-${id}`)).toBeNull();
      expect(screen.queryByTestId(`apply-request-devices-${id}`)).toBeNull();
    }
    expect(within(screen.getByRole('table')).getAllByText('Expired')).toHaveLength(4);
  });

  it('on a page left open, a request turns Expired and loses its buttons at the minute it runs out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const inMinutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();
      serve(request('b', { expiresAt: inMinutes(5) }), request('e', { status: 'approved', expiresAt: inMinutes(10) }));
      render(<BaselineApplyTab mode="approvals-only" />);
      expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Execute' })).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000); });
      expect(screen.queryByRole('button', { name: /Approve|Reject/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Execute' })).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 + 1000); });
      expect(screen.queryByRole('button', { name: 'Execute' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
