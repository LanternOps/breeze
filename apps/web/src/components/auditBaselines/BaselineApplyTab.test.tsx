import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BaselineApplyTab from './BaselineApplyTab';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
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
