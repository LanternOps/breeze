import '@/lib/i18n';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DeviceSoftwareInventory from './DeviceSoftwareInventory';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

const mayExecute = vi.hoisted(() => ({ current: true }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string, action: string) => resource === 'devices' && action === 'execute' && mayExecute.current }),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);
const showToastMock = vi.mocked(showToast);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

// Route by URL so the mount-time lookup of running commands never consumes a
// response queued for the POST under test.
const mockApi = (post?: { ok: boolean; body: unknown; status?: number }) => {
  fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (init?.method === 'POST') return makeJsonResponse(post?.body, post?.ok ?? true, post?.status);
    if (u.includes('/commands?status=')) return makeJsonResponse({ data: [] });
    return makeJsonResponse(SOFTWARE_FIXTURE);
  });
};

const postCalls = () => fetchWithAuthMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST');

const deviceId = '11111111-1111-1111-1111-111111111111';

const SOFTWARE_FIXTURE = {
  thirdPartyUpdatesManaged: false,
  data: [
    {
      id: 'sw-chrome',
      name: 'Google Chrome',
      version: '125.0.6422.142',
      publisher: 'Google LLC',
      installDate: '2026-02-01',
      updateAvailable: true,
      availableVersion: '131.0.6778.86',
      updatePackageId: 'Google.Chrome',
      updateSource: 'third_party',
    },
    {
      id: 'sw-safari',
      name: 'Safari',
      version: '17.5',
      publisher: 'Apple Inc.',
      installDate: '2026-01-01',
    },
    {
      // Windows row with no known update — the Update button must be disabled.
      id: 'sw-noupdate',
      name: 'Legacy Tool',
      version: '1.0.0',
      publisher: 'Acme Corp',
      installDate: '2024-05-01',
    },
  ],
};

describe('DeviceSoftwareInventory action buttons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reload lookups for in-flight commands: default to "nothing running".
    fetchWithAuthMock.mockImplementation(async (url: string) =>
      String(url).includes('/commands?status=') ? makeJsonResponse({ data: [] }) : (undefined as unknown as Response)
    );
  });

  // #14627: the server refuses an update of a package that has a held version.
  describe('an update refused for a held version', () => {
    const refusal = {
      error: 'A version of this package is held',
      code: 'held_version',
      held: [
        { packageId: 'Google.Chrome', version: '131.0.6778.86', reasonCode: 'removes_app', origin: 'auto', expiresAt: null },
        { packageId: 'Google.Chrome', version: '130.0.1', reasonCode: 'fails_to_install', origin: 'advisory', expiresAt: null },
      ],
    };
    const answer = (posts: Response[]) =>
      fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (init?.method === 'POST') return posts.shift()!;
        return makeJsonResponse(String(url).includes('/commands?status=') ? { data: [] } : SOFTWARE_FIXTURE);
      });
    const bodies = () => postCalls().map(([, init]) => JSON.parse(String((init as RequestInit).body)));

    it('names the held versions and why, with no error toast, and repeats the update once confirmed', async () => {
      answer([makeJsonResponse(refusal, false, 409), makeJsonResponse({ commandId: 'c1' })]);
      render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);
      fireEvent.click(await screen.findByTestId('software-update-sw-chrome'));

      const dialog = await screen.findByTestId('held-install-dialog');
      expect(dialog).toHaveTextContent('Google Chrome 131.0.6778.86 is held: it removed the app on devices.');
      expect(dialog).toHaveTextContent('Google Chrome 130.0.1 is held: a Breeze advisory reports that it fails to install.');
      expect(showToastMock).not.toHaveBeenCalled();
      expect(bodies()).toEqual([{ name: 'Google Chrome', packageId: 'Google.Chrome' }]);

      fireEvent.click(screen.getByTestId('held-install-confirm'));
      await waitFor(() => expect(bodies()).toHaveLength(2));
      expect(bodies()[1]).toEqual({
        name: 'Google Chrome',
        packageId: 'Google.Chrome',
        confirmHeld: [{ version: '131.0.6778.86' }, { version: '130.0.1' }],
      });
      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
      expect(screen.queryByTestId('held-install-dialog')).toBeNull();
    });

    it('cancelling sends nothing', async () => {
      answer([makeJsonResponse(refusal, false, 409)]);
      render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);
      fireEvent.click(await screen.findByTestId('software-update-sw-chrome'));
      await screen.findByTestId('held-install-dialog');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByTestId('held-install-dialog')).toBeNull());
      expect(postCalls()).toHaveLength(1);
    });

    it('a refusal that names no version is an error toast, not a dialog that can never pass', async () => {
      answer([makeJsonResponse({ ...refusal, held: [] }, false, 409)]);
      render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);
      fireEvent.click(await screen.findByTestId('software-update-sw-chrome'));
      await waitFor(() => expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(screen.queryByTestId('held-install-dialog')).toBeNull();
    });
  });

  it('renders Update and Uninstall buttons enabled on Windows', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(SOFTWARE_FIXTURE));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    const updateBtn = await screen.findByTestId('software-update-sw-chrome');
    const uninstallBtn = await screen.findByTestId('software-uninstall-sw-chrome');
    expect(updateBtn).not.toBeDisabled();
    expect(uninstallBtn).not.toBeDisabled();
  });

  it.each([['user', 'Per-user'], ['store', 'Store app']])('marks a program with scope %s and offers no action for it', async (scope, badge) => {
    const [chrome] = SOFTWARE_FIXTURE.data;
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({
      data: [{ ...chrome, id: 'sw-observed', scope, updateAvailable: true }, { ...chrome, id: 'sw-machine', scope: null }],
    }));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    expect(await screen.findByTestId('software-observed-sw-observed')).toHaveTextContent(badge);
    expect(screen.getByTestId('software-update-sw-observed')).toBeDisabled();
    expect(screen.getByTestId('software-uninstall-sw-observed')).toBeDisabled();
    expect(screen.queryByTestId('software-observed-sw-machine')).toBeNull();
    expect(screen.getByTestId('software-uninstall-sw-machine')).not.toBeDisabled();
  });

  it('disables Update + Uninstall for Apple-published rows on macOS', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(SOFTWARE_FIXTURE));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="macos" />);

    const updateBtn = await screen.findByTestId('software-update-sw-safari');
    const uninstallBtn = await screen.findByTestId('software-uninstall-sw-safari');
    expect(updateBtn).toBeDisabled();
    expect(uninstallBtn).toBeDisabled();
    expect(updateBtn.getAttribute('title')).toContain('Apple-signed');
  });

  it('queues an update via POST /devices/:id/software/update and shows success toast', async () => {
    mockApi({ ok: true, body: { success: true, commandId: 'cmd-1', action: 'update' } });

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    const updateBtn = await screen.findByTestId('software-update-sw-chrome');
    fireEvent.click(updateBtn);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/software/update`,
        expect.objectContaining({
          method: 'POST',
          // Updates send the winget packageId (not a pinned version) so the
          // agent upgrades by --id to the latest available.
          body: JSON.stringify({ name: 'Google Chrome', packageId: 'Google.Chrome' }),
        })
      );
    });

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'success',
          message: expect.stringContaining('Update to 131.0.6778.86 queued'),
        })
      );
    });
  });

  it('forwards a winget packageId that contains "+" (#14566)', async () => {
    const fixture = {
      thirdPartyUpdatesManaged: false,
      data: [
        {
          id: 'sw-npp',
          name: 'Notepad++',
          version: '8.6.9',
          publisher: 'Notepad++ Team',
          installDate: '2026-02-01',
          updateAvailable: true,
          availableVersion: '8.7.1',
          updatePackageId: 'Notepad++.Notepad++',
          updateSource: 'third_party',
        },
      ],
    };
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse(fixture))
      .mockResolvedValueOnce(makeJsonResponse({ success: true, commandId: 'c', action: 'update' }));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    fireEvent.click(await screen.findByTestId('software-update-sw-npp'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/software/update`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Notepad++', packageId: 'Notepad++.Notepad++' }),
        })
      );
    });
  });

  it('forwards a "winget:"-prefixed packageId without the prefix (#14583)', async () => {
    const fixture = {
      thirdPartyUpdatesManaged: false,
      data: [
        {
          id: 'sw-npp',
          name: 'Notepad++ (x64)',
          version: '8.9.8',
          publisher: 'Notepad++ Team',
          installDate: '2026-02-01',
          updateAvailable: true,
          availableVersion: '8.9.9.1',
          updatePackageId: 'winget:Notepad++.Notepad++',
          updateSource: 'third_party',
        },
      ],
    };
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse(fixture))
      .mockResolvedValueOnce(makeJsonResponse({ success: true, commandId: 'c', action: 'update' }));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    fireEvent.click(await screen.findByTestId('software-update-sw-npp'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/software/update`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Notepad++ (x64)', packageId: 'Notepad++.Notepad++' }),
        })
      );
    });
  });

  it('does not forward a packageId with shell characters; updates by name', async () => {
    const fixture = {
      thirdPartyUpdatesManaged: false,
      data: [
        {
          id: 'sw-npp',
          name: 'Notepad++',
          version: '8.6.9',
          publisher: 'Notepad++ Team',
          installDate: '2026-02-01',
          updateAvailable: true,
          availableVersion: '8.7.1',
          updatePackageId: 'Notepad++.Notepad++;calc',
          updateSource: 'third_party',
        },
      ],
    };
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse(fixture))
      .mockResolvedValueOnce(makeJsonResponse({ success: true, commandId: 'c', action: 'update' }));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    fireEvent.click(await screen.findByTestId('software-update-sw-npp'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/software/update`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Notepad++' }),
        })
      );
    });
  });

  it('does not forward a non-winget (Homebrew) packageId; updates by name', async () => {
    const macFixture = {
      thirdPartyUpdatesManaged: false,
      data: [
        {
          id: 'sw-brewchrome',
          name: 'Google Chrome',
          version: '125.0',
          publisher: 'Google LLC',
          installDate: '2026-02-01',
          updateAvailable: true,
          availableVersion: '131.0',
          updatePackageId: 'homebrew:cask:google-chrome', // colons → must NOT be forwarded
          updateSource: 'third_party',
        },
      ],
    };
    fetchWithAuthMock
      .mockResolvedValueOnce(makeJsonResponse(macFixture))
      .mockResolvedValueOnce(makeJsonResponse({ success: true, commandId: 'c', action: 'update' }));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="macos" />);

    const btn = await screen.findByTestId('software-update-sw-brewchrome');
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/software/update`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Google Chrome' }),
        })
      );
    });
  });

  it('disables Update for a Windows row with no available update', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(SOFTWARE_FIXTURE));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    const updateBtn = await screen.findByTestId('software-update-sw-noupdate');
    const uninstallBtn = await screen.findByTestId('software-uninstall-sw-noupdate');
    // Uninstall stays available; Update is gated on a real available update.
    expect(updateBtn).toBeDisabled();
    expect(uninstallBtn).not.toBeDisabled();
    expect(updateBtn.getAttribute('title')).toContain('No update available');
  });

  it('shows the available version delta and an updates-available banner', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(SOFTWARE_FIXTURE));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    // Banner reflects the single updatable row in the fixture.
    expect(await screen.findByText(/1 update available/i)).toBeTruthy();
    // Not policy-managed → nudge toward enabling third-party patching.
    expect(screen.getByText(/configuration policy/i)).toBeTruthy();
    // The Chrome row shows current → available.
    expect(screen.getByText('131.0.6778.86')).toBeTruthy();
  });

  it('shows confirmation dialog for Uninstall and only POSTs after confirm', async () => {
    mockApi({ ok: true, body: { success: true, commandId: 'cmd-2', action: 'uninstall' } });

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    const uninstallBtn = await screen.findByTestId('software-uninstall-sw-chrome');
    fireEvent.click(uninstallBtn);

    // Dialog appears
    expect(await screen.findByText('Uninstall Google Chrome?')).toBeTruthy();
    // Still no POST yet
    expect(postCalls()).toHaveLength(0);

    fireEvent.click(screen.getByTestId('confirm-uninstall'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        `/devices/${deviceId}/software/uninstall`,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'Google Chrome', version: '125.0.6422.142' }),
        })
      );
    });

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success', message: expect.stringContaining('Uninstall queued') })
      );
    });
  });

  it('shows an error toast when the API returns a failure for update', async () => {
    mockApi({ ok: false, status: 503, body: { error: 'Device offline' } });

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    const updateBtn = await screen.findByTestId('software-update-sw-chrome');
    fireEvent.click(updateBtn);

    await waitFor(() => {
      expect(showToastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('Device offline') })
      );
    });
  });

  it('Cancel closes the confirmation dialog without POSTing', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse(SOFTWARE_FIXTURE));

    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    const uninstallBtn = await screen.findByTestId('software-uninstall-sw-chrome');
    fireEvent.click(uninstallBtn);

    expect(await screen.findByText('Uninstall Google Chrome?')).toBeTruthy();

    fireEvent.click(screen.getByText('Cancel'));

    await waitFor(() => {
      expect(screen.queryByText('Uninstall Google Chrome?')).toBeNull();
    });
    // Nothing was POSTed
    expect(postCalls()).toHaveLength(0);
  });
});


describe('DeviceSoftwareInventory uninstall outcome', () => {
  const route = (opts: {
    commandPolls: Array<Record<string, unknown>>;
    running?: Array<Record<string, unknown>>;
  }) => {
    let poll = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === 'POST') {
        return makeJsonResponse({ success: true, commandId: 'cmd-9', action: 'uninstall' });
      }
      if (u.includes('/commands?status=pending')) return makeJsonResponse({ data: opts.running ?? [] });
      if (u.includes('/commands?status=sent')) return makeJsonResponse({ data: [] });
      if (u.includes('/commands/cmd-9')) {
        const next = opts.commandPolls[Math.min(poll++, opts.commandPolls.length - 1)];
        return makeJsonResponse({ data: { id: 'cmd-9', type: 'software_uninstall', ...next } });
      }
      return makeJsonResponse(SOFTWARE_FIXTURE);
    });
  };

  const startUninstall = async () => {
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);
    fireEvent.click(await screen.findByTestId('software-uninstall-sw-chrome'));
    fireEvent.click(await screen.findByTestId('confirm-uninstall'));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows Uninstalling… while the command is pending, then succeeded and refreshes the list', async () => {
    route({ commandPolls: [{ status: 'sent' }, { status: 'completed', result: { status: 'completed' } }] });
    await startUninstall();

    expect(await screen.findByTestId('software-uninstall-status-sw-chrome')).toHaveTextContent('Uninstalling');

    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });

    await waitFor(() =>
      expect(screen.getByTestId('software-uninstall-status-sw-chrome')).toHaveTextContent('Uninstalled')
    );
    expect(showToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'success', message: expect.stringContaining('Google Chrome') })
    );
    // inventory was re-fetched after completion
    const inventoryFetches = fetchWithAuthMock.mock.calls.filter(([u]) => String(u).includes('/software?limit='));
    expect(inventoryFetches.length).toBeGreaterThanOrEqual(2);
  });

  it('shows the stored failure reason as text, never HTML', async () => {
    const reason = 'msiexec exited with code 1603 <img src=x onerror=alert(1)>';
    route({ commandPolls: [{ status: 'failed', result: { status: 'failed', error: reason } }] });
    await startUninstall();
    await screen.findByTestId('software-uninstall-status-sw-chrome');

    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });

    const status = await screen.findByTestId('software-uninstall-status-sw-chrome');
    await waitFor(() => expect(status).toHaveTextContent('Uninstall failed'));
    const detail = await screen.findByTestId('software-uninstall-error-sw-chrome');
    expect(detail.textContent).toContain(reason);
    expect(detail.querySelector('img')).toBeNull();
    expect(showToastMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  });

  it('restores the pending state after a reload from the device queue', async () => {
    route({
      commandPolls: [{ status: 'sent' }],
      running: [{ id: 'cmd-9', type: 'software_uninstall', status: 'pending', payload: { name: 'Google Chrome', version: '125.0.6422.142' } }],
    });
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" />);

    expect(await screen.findByTestId('software-uninstall-status-sw-chrome')).toHaveTextContent('Uninstalling');
    expect(screen.getByTestId('software-uninstall-sw-chrome')).toBeDisabled();
  });

  it('stops showing Uninstalling when the stored command can no longer be read (404)', async () => {
    let n = 0;
    fetchWithAuthMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === 'POST') return makeJsonResponse({ success: true, commandId: 'cmd-9', action: 'uninstall' });
      if (u.includes('/commands?status=')) return makeJsonResponse({ data: [] });
      if (u.includes('/commands/cmd-9')) { n++; return makeJsonResponse({ error: 'Command not found' }, false, 404); }
      return makeJsonResponse(SOFTWARE_FIXTURE);
    });
    await startUninstall();
    await screen.findByTestId('software-uninstall-status-sw-chrome');
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    await waitFor(() =>
      expect(screen.getByTestId('software-uninstall-status-sw-chrome')).toHaveTextContent('Uninstall failed')
    );
    // polling stopped once the state became terminal
    const seen = n;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(n).toBe(seen);
  });
});

describe('DeviceSoftwareInventory choices in the address', () => {
  const list = (count: number, extra: Record<string, unknown> = {}) => fetchWithAuthMock.mockImplementation(async (url: string) =>
    makeJsonResponse({ data: String(url).includes('/software?') ? Array.from({ length: count }, (_, i) => ({
      id: `s${i}`, name: `App ${String(i).padStart(2, '0')}`, version: '1.0', publisher: i % 2 ? 'Odd & Sons' : 'Even', ...extra,
    })) : [] }));
  const open = (osType = 'windows') => render(<DeviceSoftwareInventory deviceId={deviceId} osType={osType} />);

  beforeEach(() => {
    vi.clearAllMocks();
    mayExecute.current = true;
    window.history.replaceState(null, '', '/devices/d1#software');
  });
  afterEach(() => window.history.replaceState(null, '', '/'));

  it('shows the same page, search and publisher after a reload', async () => {
    list(120);
    const first = open();
    fireEvent.change(await screen.findByTestId('software-publisher-filter'), { target: { value: 'Odd & Sons' } });
    fireEvent.change(screen.getByTestId('software-search'), { target: { value: 'App' } });
    fireEvent.keyDown(screen.getByTestId('software-search'), { key: 'Enter' });
    fireEvent.click(screen.getByText('Last'));
    expect(screen.getByText('App 119')).toBeInTheDocument();
    first.unmount();

    open();
    expect(await screen.findByText('App 119')).toBeInTheDocument();
    expect(screen.getByTestId('software-search')).toHaveValue('App');
    expect(screen.getByTestId('software-publisher-filter')).toHaveValue('Odd & Sons');
    expect(screen.queryByText('App 118')).toBeNull();
  });

  it('starts at the first page again when a filter changes', async () => {
    list(120);
    window.history.replaceState(null, '', '/devices/d1#software&swPage=3');
    open();
    expect(await screen.findByText('App 50')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('software-publisher-filter'), { target: { value: 'Even' } });
    expect(screen.getByText('App 00')).toBeInTheDocument();
    expect(window.location.hash).not.toContain('swPage');
  });

  it('shows the last page when the address names one that the list does not have', async () => {
    list(30);
    window.history.replaceState(null, '', '/devices/d1#software&swPage=9');
    open();
    expect(await screen.findByText('App 29')).toBeInTheDocument();
  });

  it('lets a publisher that this device does not have be taken off', async () => {
    list(3);
    window.history.replaceState(null, '', '/devices/d1#software&swPublisher=Gone');
    open();
    expect(await screen.findByText('No software matches your filters.')).toBeInTheDocument();
    expect(screen.getByTestId('software-publisher-filter')).toHaveValue('Gone');
    fireEvent.click(screen.getByText('Clear'));
    expect(screen.getByText('App 00')).toBeInTheDocument();
  });

  it('ignores the Apple choice of a link on a device that does not offer it', async () => {
    list(3);
    window.history.replaceState(null, '', '/devices/d1#software&swType=apple');
    open();
    expect(await screen.findByText('App 00')).toBeInTheDocument();
  });

  it('keeps the Apple choice of a Mac after a reload', async () => {
    list(2);
    const first = open('macos');
    await screen.findByText('App 00');
    const choices = () => screen.getAllByRole('button').filter((b) => b.hasAttribute('aria-pressed'));
    fireEvent.click(choices()[1]!);
    expect(screen.queryByText('App 00')).toBeNull();
    first.unmount();
    open('macos');
    expect(await screen.findByText('No software matches your filters.')).toBeInTheDocument();
    expect(choices()[1]).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows an install day as that day, west of UTC too', async () => {
    list(1, { installDate: '2026-02-01' });
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" timezone="America/Los_Angeles" />);
    expect((await screen.findByText('App 00')).closest('tr')).toHaveTextContent('2/1/2026');
  });

  it('offers no action to a person who may not run commands on devices', async () => {
    mayExecute.current = false;
    list(1);
    open();
    await screen.findByText('App 00');
    expect(screen.queryByTestId('software-uninstall-s0')).toBeNull();
    expect(screen.queryByTestId('software-update-s0')).toBeNull();
  });

  it('asks about an uninstall in the shared dialog, which Escape closes', async () => {
    list(1);
    open();
    fireEvent.click(await screen.findByTestId('software-uninstall-s0'));
    const dialog = await screen.findByRole('dialog', { name: 'Uninstall App 00?' });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(postCalls()).toHaveLength(0);
  });

  it('names the version, and says that an offline device gets the command later', async () => {
    list(1);
    render(<DeviceSoftwareInventory deviceId={deviceId} osType="windows" offline />);
    fireEvent.click(await screen.findByTestId('software-uninstall-s0'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Version: 1.0');
    expect(dialog).toHaveTextContent('The device is offline.');
  });
});
