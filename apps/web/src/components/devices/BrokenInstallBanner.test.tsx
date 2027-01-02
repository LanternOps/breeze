import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  repair: vi.fn(),
  recheck: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock('@/lib/api/brokenInstalls', () => ({
  listBrokenInstalls: api.list,
  repairBrokenInstall: api.repair,
  recheckBrokenInstall: api.recheck,
  dismissBrokenInstall: api.dismiss,
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../shared/Toast', () => ({ showToast: toast }));
const auth = vi.hoisted(() => ({ permissions: undefined as { resource: string; action: string }[] | undefined }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { permissions: auth.permissions } }),
}));

import { HttpError } from '@/lib/httpError';
import BrokenInstallBanner from './BrokenInstallBanner';

const record = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  provider: 'winget',
  packageId: 'Zoom.Zoom',
  status: 'open',
  fromVersion: '6.3.9.1100',
  failedVersion: '6.4.1.1234',
  restoreResult: 'failed',
  openedAt: '2026-12-19T00:00:00Z',
  closedAt: null,
  lastVerifiedAt: null,
  nextVerifyAt: null,
  alertId: null,
  ...over,
});
const ok = (body: unknown = { success: true }) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
const refuse = (status: number, body: unknown) =>
  ({ ok: false, status, json: async () => body }) as unknown as Response;

describe('BrokenInstallBanner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.permissions = undefined;
    api.list.mockResolvedValue([record()]);
  });

  it('renders one banner per open record and none for closed ones', async () => {
    api.list.mockResolvedValue([
      record(),
      record({ id: 'r2', packageId: 'Other.App' }),
      record({ id: 'r3', status: 'dismissed' }),
      record({ id: 'r4', status: 'recovered' }),
    ]);
    render(<BrokenInstallBanner deviceId="d1" />);
    await screen.findByTestId('broken-install-banner-r1');
    expect(screen.getByTestId('broken-install-banner-r2')).toBeTruthy();
    expect(screen.queryByTestId('broken-install-banner-r3')).toBeNull();
    expect(screen.queryByTestId('broken-install-banner-r4')).toBeNull();
  });

  it('names the app, both versions, and the failed restore', async () => {
    render(<BrokenInstallBanner deviceId="d1" />);
    const banner = await screen.findByTestId('broken-install-banner-r1');
    expect(banner.textContent).toContain('Zoom.Zoom is missing after an update to 6.4.1.1234 (was 6.3.9.1100).');
    expect(banner.textContent).toContain('Breeze tried to put 6.3.9.1100 back and could not.');
  });

  // #14618 item 3: the banner names the app; the winget package id stays as a secondary line.
  it('names the app by its display name, with the package id beneath', async () => {
    api.list.mockResolvedValue([record({ displayName: 'Zoom' })]);
    render(<BrokenInstallBanner deviceId="d1" />);
    const banner = await screen.findByTestId('broken-install-banner-r1');
    expect(banner.textContent).toContain('Zoom is missing after an update to 6.4.1.1234 (was 6.3.9.1100).');
    expect(banner.textContent).not.toContain('Zoom.Zoom is missing');
    expect(screen.getByTestId('broken-install-package-r1').textContent).toBe('Zoom.Zoom');
  });

  it('falls back to the package id when the record has no display name, without repeating it', async () => {
    api.list.mockResolvedValue([record({ displayName: null })]);
    render(<BrokenInstallBanner deviceId="d1" />);
    const banner = await screen.findByTestId('broken-install-banner-r1');
    expect(banner.textContent).toContain('Zoom.Zoom is missing after an update to 6.4.1.1234 (was 6.3.9.1100).');
    expect(screen.queryByTestId('broken-install-package-r1')).toBeNull();
  });

  it('has no restore line when no restore was attempted', async () => {
    api.list.mockResolvedValue([record({ restoreResult: 'not_attempted' })]);
    render(<BrokenInstallBanner deviceId="d1" />);
    const banner = await screen.findByTestId('broken-install-banner-r1');
    expect(banner.textContent).not.toContain('could not');
  });

  it('Reinstall posts the previous version, then refetches', async () => {
    api.repair.mockResolvedValue(ok({ success: true, commandId: 'c1' }));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-reinstall-r1'));
    await waitFor(() => expect(api.repair).toHaveBeenCalledWith('d1', 'r1', 'previous'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it('Install latest posts the latest target', async () => {
    api.repair.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-latest-r1'));
    await waitFor(() => expect(api.repair).toHaveBeenCalledWith('d1', 'r1', 'latest'));
  });

  // #14618: Install latest showed the Reinstall toast.
  it('Install latest confirms the latest version was queued, not a reinstall', async () => {
    api.repair.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-latest-r1'));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: 'Latest version queued. The device will report the result.' }),
      ),
    );
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Reinstall') }));
  });

  it('Reinstall confirms the reinstall was queued', async () => {
    api.repair.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-reinstall-r1'));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: 'Reinstall queued. The device will report the result.' }),
      ),
    );
  });

  it('hides Reinstall when the previous version is not known', async () => {
    api.list.mockResolvedValue([record({ fromVersion: null })]);
    render(<BrokenInstallBanner deviceId="d1" />);
    const banner = await screen.findByTestId('broken-install-banner-r1');
    expect(screen.queryByTestId('broken-install-reinstall-r1')).toBeNull();
    expect(screen.getByTestId('broken-install-latest-r1')).toBeTruthy();
    expect(banner.textContent).not.toContain('undefined');
  });

  it('Re-check posts to the re-check route', async () => {
    api.recheck.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-recheck-r1'));
    await waitFor(() => expect(api.recheck).toHaveBeenCalledWith('d1', 'r1'));
  });

  it('Dismiss asks first and posts only after the confirm', async () => {
    api.dismiss.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-dismiss-r1'));
    expect(api.dismiss).not.toHaveBeenCalled();
    expect(screen.getByText('The app was meant to be removed.')).toBeTruthy();
    fireEvent.click(screen.getByTestId('broken-install-dismiss-confirm'));
    await waitFor(() => expect(api.dismiss).toHaveBeenCalledWith('d1', 'r1'));
  });

  it('shows the agent-too-old message on a 409 agent_too_old', async () => {
    api.repair.mockResolvedValue(refuse(409, { error: 'old', code: 'agent_too_old' }));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-latest-r1'));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: 'Update the Breeze agent on this device to repair from here.' }),
      ),
    );
  });

  it('disables every button of the record while a request is in flight', async () => {
    let release!: (r: Response) => void;
    api.recheck.mockReturnValue(new Promise<Response>((r) => { release = r; }));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-recheck-r1'));
    await waitFor(() => expect((screen.getByTestId('broken-install-recheck-r1') as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByTestId('broken-install-latest-r1') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('broken-install-recheck-r1'));
    expect(api.recheck).toHaveBeenCalledTimes(1);
    release(ok());
    // Queued: Dismiss comes back, a second re-check does not.
    await waitFor(() => expect((screen.getByTestId('broken-install-dismiss-r1') as HTMLButtonElement).disabled).toBe(false));
    expect((screen.getByTestId('broken-install-recheck-r1') as HTMLButtonElement).disabled).toBe(true);
  });

  it('says so when the records cannot be read', async () => {
    api.list.mockRejectedValue(new Error('boom'));
    render(<BrokenInstallBanner deviceId="d1" />);
    expect(await screen.findByTestId('broken-install-load-failed')).toBeTruthy();
  });
});

describe('BrokenInstallBanner refresh', () => {
  it('keeps the banner but says so when the refresh after an action fails', async () => {
    api.list.mockResolvedValueOnce([record()]).mockRejectedValueOnce(new Error('boom'));
    api.recheck.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-recheck-r1'));
    expect(await screen.findByTestId('broken-install-refresh-failed')).toBeTruthy();
    expect(screen.getByTestId('broken-install-banner-r1')).toBeTruthy();
  });

  it('disables the buttons of every record while one request is in flight', async () => {
    api.list.mockResolvedValue([record(), record({ id: 'r2' })]);
    api.recheck.mockReturnValue(new Promise(() => {}));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-recheck-r1'));
    await waitFor(() => expect((screen.getByTestId('broken-install-recheck-r2') as HTMLButtonElement).disabled).toBe(true));
  });
});

describe('BrokenInstallBanner without the permission to run commands', () => {
  it('shows the record without its actions', async () => {
    auth.permissions = [{ resource: 'devices', action: 'read' }];
    api.list.mockResolvedValue([record()]);
    render(<BrokenInstallBanner deviceId="d1" />);
    expect(await screen.findByTestId('broken-install-banner-r1')).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toEqual([]);
    auth.permissions = undefined;
  });

  it('offers them with the permission', async () => {
    auth.permissions = [{ resource: 'devices', action: 'execute' }];
    api.list.mockResolvedValue([record()]);
    render(<BrokenInstallBanner deviceId="d1" />);
    expect(await screen.findByTestId('broken-install-recheck-r1')).toBeEnabled();
    expect(screen.getByTestId('broken-install-dismiss-r1')).toBeEnabled();
    auth.permissions = undefined;
  });
});

describe('BrokenInstallBanner stale state', () => {
  it('keeps repair and re-check disabled after one is queued, but not Dismiss', async () => {
    api.recheck.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-recheck-r1'));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect((screen.getByTestId('broken-install-latest-r1') as HTMLButtonElement).disabled).toBe(true));
    expect((screen.getByTestId('broken-install-recheck-r1') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('broken-install-dismiss-r1') as HTMLButtonElement).disabled).toBe(false);
  });

  it('re-reads and drops the banner when the record closed meanwhile (409 not_open)', async () => {
    api.list.mockResolvedValueOnce([record()]).mockResolvedValueOnce([]);
    api.repair.mockResolvedValue(refuse(409, { error: 'closed', code: 'not_open' }));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-latest-r1'));
    await waitFor(() => expect(screen.queryByTestId('broken-install-banner-r1')).toBeNull());
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('a repair that was never sent, as the session could not be renewed, can be tried again at once', async () => {
    api.repair.mockRejectedValue(Object.assign(new Error('session'), { name: 'AuthRefreshUnavailableError' }));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-reinstall-r1'));
    await waitFor(() => expect(toast).toHaveBeenCalledWith({ type: 'error', message: expect.stringContaining('You are still signed in') }));
    await waitFor(() => expect(screen.getByTestId('broken-install-reinstall-r1')).toBeEnabled());
  });

  it('says to turn on two-factor sign-in on a 403 MFA_REQUIRED', async () => {
    api.recheck.mockResolvedValue(refuse(403, { error: 'MFA required', code: 'MFA_REQUIRED' }));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-recheck-r1'));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('two-factor') })),
    );
  });
});

describe('BrokenInstallBanner without an answer', () => {
  it.each([
    ['the connection was lost', async () => { throw new TypeError('Failed to fetch'); }],
    ['a gateway answered', async () => refuse(504, null)],
  ])('says the action may have been done and does not offer it again (%s)', async (_name, lost) => {
    api.repair.mockImplementation(lost);
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-reinstall-r1'));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'warning', message: expect.stringContaining('may have been done already') })),
    );
    expect(toast).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('broken-install-dismiss-r1')).toBeEnabled());
    expect(screen.getByTestId('broken-install-reinstall-r1')).toBeDisabled();
    expect(screen.getByTestId('broken-install-recheck-r1')).toBeDisabled();
    // What the device shows now is read again.
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});

describe('BrokenInstallBanner when nothing was queued', () => {
  it('shows the reason and lets the user try again', async () => {
    api.repair.mockResolvedValue(refuse(503, { error: 'Device is decommissioned, cannot execute command', code: 'device_decommissioned' }));
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-reinstall-r1'));
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Device is decommissioned, cannot execute command' })),
    );
    await waitFor(() => expect(screen.getByTestId('broken-install-reinstall-r1')).toBeEnabled());
  });
});

describe('BrokenInstallBanner: Retry', () => {
  it('reads the records again after a failed read, once for two presses', async () => {
    api.list.mockRejectedValueOnce(new Error('boom')).mockResolvedValue([record()]);
    render(<BrokenInstallBanner deviceId="d1" />);
    const retry = await screen.findByTestId('broken-install-load-retry');
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(await screen.findByTestId('broken-install-banner-r1')).toBeTruthy();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('broken-install-load-failed')).toBeNull();
  });

  it('keeps the focus in its place when it turns out that nothing is missing', async () => {
    api.list.mockRejectedValueOnce(new Error('boom')).mockResolvedValue([]);
    render(<BrokenInstallBanner deviceId="d1" />);
    const retry = await screen.findByTestId('broken-install-load-retry');
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('broken-install-load-failed')).toBeNull());
    await waitFor(() => expect(document.activeElement).toHaveAttribute('aria-label', 'Missing apps'));
  });

  it('reads again after a failed refresh as well', async () => {
    api.list.mockResolvedValueOnce([record()]).mockRejectedValueOnce(new Error('boom')).mockResolvedValue([record()]);
    api.recheck.mockResolvedValue(ok());
    render(<BrokenInstallBanner deviceId="d1" />);
    fireEvent.click(await screen.findByTestId('broken-install-recheck-r1'));
    fireEvent.click(await screen.findByTestId('broken-install-refresh-retry'));
    await waitFor(() => expect(screen.queryByTestId('broken-install-refresh-failed')).toBeNull());
    expect(screen.getByTestId('broken-install-banner-r1')).toBeTruthy();
  });
});

it('says nothing when the session ended, also after Retry', async () => {
  api.list.mockRejectedValueOnce(new Error('boom')).mockRejectedValue(new HttpError(401));
  render(<BrokenInstallBanner deviceId="d1" />);
  fireEvent.click(await screen.findByTestId('broken-install-load-retry'));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(api.list).toHaveBeenCalledTimes(2);
});
