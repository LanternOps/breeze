import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: fetchMock,
}));
vi.mock('./BackupVerificationTab', () => ({ default: () => null }));
vi.mock('./DeviceVaultStatus', () => ({ default: () => null }));
vi.mock('./ExternalBackupCard', () => ({ default: () => null }));

import { useAuthStore } from '../../stores/auth';
import DeviceBackupTab from './DeviceBackupTab';

const signIn = (...grants: Array<[string, string]>) =>
  useAuthStore.setState({
    user: {
      id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true,
      permissions: grants.map(([resource, action]) => ({ resource, action })),
    } as never,
  });
const job = { id: 'job-1', deviceId: 'd1', type: 'file', status: 'completed', startedAt: '2026-03-30T00:00:00Z', completedAt: '2026-03-30T00:10:00Z', totalSize: 1, errorCount: 0 };

let isProtected: boolean;
beforeEach(() => {
  isProtected = true;
  fetchMock.mockImplementation(async (url: string) =>
    url.startsWith('/backup/status') ? Response.json({ data: { protected: isProtected, lastJob: job, lastFinishedJob: job, activeJobs: [] } })
      : url.startsWith('/backup/jobs') ? Response.json({ data: [job] })
        : Response.json({ data: [] }));
});

/** A session with this scope; null while the token is not read yet. */
const session = (scope: 'partner' | 'organization' | null) =>
  useAuthStore.setState({ tokens: scope && { accessToken: `h.${btoa(JSON.stringify({ scope, orgId: 'o1', partnerId: 'p1' }))}.s`, expiresInSeconds: 900 } } as never);

describe('the link from the job history to all jobs', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/devices/d1#backup');
    const jobs = Array.from({ length: 21 }, (_, n) => ({ ...job, id: `job-${n}`, deviceName: 'SRV-01' }));
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith('/backup/status') ? Response.json({ data: { protected: true, activeJobs: [] } })
        : Response.json({ data: url.startsWith('/backup/jobs') ? jobs : [] }));
  });

  it.each([
    ['organization', 'backup', true],
    ['partner', 'backup', false],
    ['partner', 'organizations', true],
    [null, 'backup', false],
  ] as const)('scope %s with %s:read: %s', async (scope, resource, opens) => {
    session(scope);
    signIn([resource, 'read']);
    render(<DeviceBackupTab deviceId="d1" deviceStatus="online" />);
    expect(await screen.findByTestId('device-backup-jobs-limit')).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByRole('link', { name: /All backup jobs/ }) !== null).toBe(opens);
  });
});

const run = () => screen.queryByRole('button', { name: 'Run backup now' });

describe('the backup tab by permission', () => {
  it('offers "Run backup now" to a person who may run commands on devices', async () => {
    signIn(['backup', 'read'], ['devices', 'execute']);
    render(<DeviceBackupTab deviceId="d1" deviceStatus="offline" />);
    expect(await screen.findByTestId('device-backup-last-backup')).toBeInTheDocument();
    expect(run()).toBeDisabled();
    expect(screen.getByText(/Device is offline/)).toBeInTheDocument();
  });

  it('leaves the button and what holds it back out for a reader, who can still read the status again', async () => {
    signIn(['backup', 'read'], ['devices', 'read']);
    render(<DeviceBackupTab deviceId="d1" deviceStatus="offline" />);
    expect(await screen.findByTestId('device-backup-last-backup')).toBeInTheDocument();
    expect(run()).toBeNull();
    expect(screen.queryByText(/Device is offline/)).toBeNull();
    expect(screen.getByRole('button', { name: /Refresh/ })).toBeEnabled();
  });

  it('still tells a reader that no backup policy is assigned', async () => {
    isProtected = false;
    signIn(['backup', 'read'], ['devices', 'read']);
    render(<DeviceBackupTab deviceId="d1" deviceStatus="online" />);
    expect(await screen.findByText(/Assign a backup policy/)).toBeInTheDocument();
    expect(run()).toBeNull();
  });

  const backupReads = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/backup/'));

  it('reads nothing while the permissions are not known', async () => {
    fetchMock.mockClear();
    useAuthStore.setState({ user: { id: 'u1', email: 'reader@example.com', name: 'Reader', mfaEnabled: true } as never });
    render(<DeviceBackupTab deviceId="d1" deviceStatus="online" />);
    await act(async () => {});
    expect(backupReads()).toHaveLength(0);
    expect(screen.queryByTestId('device-backup-denied')).toBeNull();
    act(() => signIn(['backup', 'read'], ['devices', 'execute']));
    expect(await screen.findByTestId('device-backup-last-backup')).toBeInTheDocument();
    expect(run()).toBeEnabled();
  });

  it('asks for nothing that the role cannot read, and says so once', async () => {
    fetchMock.mockClear();
    signIn(['devices', 'read']);
    render(<DeviceBackupTab deviceId="d1" deviceStatus="online" />);
    expect(await screen.findByTestId('device-backup-denied')).toBeInTheDocument();
    await act(async () => {});
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
