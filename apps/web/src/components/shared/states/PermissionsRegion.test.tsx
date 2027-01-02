/** The four places that wait for the permissions of the person: loading, a failed read, and what comes after. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { JSX } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { BackupTabStrip, useBackupTab } from '../../backup/BackupTabStrip';
import DeviceFilesystemTab from '../../devices/DeviceFilesystemTab';
import QuickSupportPage from '../../remote/QuickSupportPage';
import RemoteAccessPage from '../../remote/RemoteAccessPage';

vi.mock('@/stores/auth', async () => {
  const { create } = await import('zustand');
  return { registerOrgIdProvider: vi.fn(), fetchWithAuth: vi.fn(), fetchAndApplyPreferences: () => account.read(), useAuthStore: create(() => ({})) };
});

const account = vi.hoisted(() => ({ reads: 0, answer: undefined as unknown as PromiseWithResolvers<void>, read: (): Promise<void> => Promise.resolve() }));
const session = (permissions?: string[], scope: string | null = 'partner') => ({
  user: { id: 'u1', permissions: permissions?.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })) },
  tokens: scope && { accessToken: `h.${btoa(JSON.stringify({ scope, partnerId: 'p1' }))}.s` },
});
/** The read ends; without `permissions` it failed. */
const answer = (permissions?: string[]) => act(async () => {
  if (permissions) useAuthStore.setState(session(permissions) as never);
  account.answer.resolve();
});

function Backup() {
  return <BackupTabStrip {...useBackupTab()} />;
}

beforeEach(() => {
  account.reads = 0;
  account.read = () => {
    account.reads += 1;
    account.answer = Promise.withResolvers();
    return account.answer.promise;
  };
  useAuthStore.setState(session() as never);
  vi.mocked(fetchWithAuth).mockReset().mockImplementation(async () => Response.json({ data: [] }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); window.location.hash = ''; });

const PLACES: [string, () => JSX.Element, { allowed: string; denied: string | null }][] = [
  ['remote-access', () => <RemoteAccessPage />, { allowed: 'remote-quick-support-card', denied: 'remote-access-denied' }],
  ['quick-support', () => <QuickSupportPage />, { allowed: 'quick-support-new', denied: 'quick-support-denied' }],
  ['backup-tabs', () => <Backup />, { allowed: 'backup-tabs', denied: null }],
  ['filesystem-permissions', () => <DeviceFilesystemTab deviceId="d1" osType="windows" />, { allowed: 'filesystem-analyze-button', denied: 'filesystem-needs-permission' }],
];

describe.each(PLACES)('%s, while the permissions of the person are not known', (testId, place, { allowed, denied }) => {
  const refused = () => denied !== null && screen.queryByTestId(denied) !== null;

  it('is loading while they are read, and says nothing of a missing permission', async () => {
    vi.useFakeTimers();
    render(place());
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(account.reads).toBe(1);
    expect(screen.getByTestId(`${testId}-loading`)).toHaveAttribute('role', 'status');
    expect(screen.queryByTestId(`${testId}-error`)).toBeNull();
    expect(refused()).toBe(false);
  });

  it('says that they could not be read, and Retry reads them again and keeps the keyboard there', async () => {
    render(place());
    await answer();
    expect(screen.getByTestId(`${testId}-error`)).toHaveTextContent('Your permissions could not be loaded');
    expect(refused()).toBe(false);

    const retry = screen.getByTestId(`${testId}-error-retry`);
    retry.focus();
    fireEvent.click(retry);
    expect(account.reads).toBe(2);
    expect(screen.getByTestId(`${testId}-loading`)).toBeInTheDocument();
    expect(screen.queryByTestId(`${testId}-error`)).toBeNull();

    await answer();
    expect(screen.getByTestId(`${testId}-error-retry`)).toHaveFocus();
    fireEvent.click(screen.getByTestId(`${testId}-error-retry`));
    await answer(['*:*']);
    expect(await screen.findByTestId(allowed)).toBeInTheDocument();
    expect(screen.queryByTestId(`${testId}-error`)).toBeNull();
    expect(screen.queryByTestId(`${testId}-loading`)).toBeNull();
    expect(account.reads).toBe(3);
  });

  it('refuses a person without the permission once they are read', async () => {
    render(place());
    await answer(['alerts:read']);
    expect(refused()).toBe(denied !== null);
    expect(screen.queryByTestId(allowed)).toBeNull();
    expect(screen.queryByTestId(`${testId}-error`)).toBeNull();
    expect(screen.queryByTestId(`${testId}-loading`)).toBeNull();
  });

  it('asks for nothing when they are known', () => {
    useAuthStore.setState(session(['*:*']) as never);
    render(place());
    expect(account.reads).toBe(0);
    expect(screen.getByTestId(allowed)).toBeInTheDocument();
  });
});

it('the page that comes after a Retry keeps the keyboard too', async () => {
  render(<QuickSupportPage />);
  await answer();
  const retry = screen.getByTestId('quick-support-error-retry');
  retry.focus();
  fireEvent.click(retry);
  await answer(['*:*']);
  expect(screen.getByTestId('quick-support-new')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Quick Support' })).toHaveFocus());
});

it('the remote page waits for the partner of the person too, but shows the devices at once', async () => {
  vi.useFakeTimers();
  useAuthStore.setState(session(['remote:access'], null) as never);
  const { unmount } = render(<RemoteAccessPage />);
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(screen.getByTestId('remote-access-loading')).toBeInTheDocument();
  expect(account.reads).toBe(0);
  unmount();
  useAuthStore.setState(session(['remote:access', 'devices:read'], null) as never);
  render(<RemoteAccessPage />);
  expect(screen.getAllByRole('link')).toHaveLength(3);
});
