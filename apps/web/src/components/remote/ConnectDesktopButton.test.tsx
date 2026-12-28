import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ConnectDesktopButton from './ConnectDesktopButton';
import { fetchWithAuth } from '../../stores/auth';
import { showToast, _resetToastQueueForTests } from '../shared/Toast';
import { getViewerDownloadInfo } from '@/lib/viewerDownload';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

// #11621: the button gates on remote:access; these cases are about a caller who holds it.
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [{ resource: 'remote', action: 'access' }], can: () => true }),
}));

// Platform detection reads navigator, which jsdom fixes to the host machine —
// stub it so the per-OS download card is exercised deterministically.
vi.mock('@/lib/viewerDownload', () => ({
  getViewerDownloadInfo: vi.fn(),
  getAllViewerDownloads: vi.fn(() => []),
}));

vi.mock('../shared/Toast', async () => {
  const actual = await vi.importActual<typeof import('../shared/Toast')>('../shared/Toast');
  return {
    ...actual,
    showToast: vi.fn(),
  };
});

const fetchMock = vi.mocked(fetchWithAuth);
const toastMock = vi.mocked(showToast);

const jsonRes = (body: unknown, ok = true): Response =>
  ({
    ok,
    status: ok ? 200 : 500,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(body),
  }) as unknown as Response;

describe('ConnectDesktopButton — launcher skip-reason toast', () => {
  beforeEach(() => {
    _resetToastQueueForTests();
    fetchMock.mockReset();
    toastMock.mockReset();
  });

  it('toasts an explanation when partner has a launcher but THIS device is missing the identifier', async () => {
    // GET /devices/:id returns hasRemoteAccessLauncher=false WITH a skip reason
    // — the partner config exists but this device can't use it. Without the
    // toast the user would silently get WebRTC instead of their RustDesk
    // default and wonder why.
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: false,
      remoteAccessLaunchSkipReason: 'missing_device_identifier',
    }));
    // Subsequent calls (sessions/stale, sessions POST, connect-code POST) — we
    // don't care about their detail for this test; just make them succeed
    // enough that handleConnect doesn't error before the toast is checked.
    fetchMock.mockResolvedValue(jsonRes({ id: 'sess-1', code: 'code-1' }));

    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('per-device identifier'),
        }),
      );
    });
  });

  it('does NOT toast when the partner has no launcher configured at all (no_provider_configured)', async () => {
    // The "expected empty" case — no partner config means nothing surprising
    // is happening, so we proceed silently to WebRTC.
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: false,
      remoteAccessLaunchSkipReason: 'no_provider_configured',
    }));
    fetchMock.mockResolvedValue(jsonRes({ id: 'sess-1', code: 'code-1' }));

    render(<ConnectDesktopButton deviceId="dev-2" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    // Give the click handler time to run; if a toast was going to fire, it
    // would have by this point.
    await new Promise((r) => setTimeout(r, 20));
    expect(toastMock).not.toHaveBeenCalled();
  });

  it('toasts a different message for provider_disabled', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: false,
      remoteAccessLaunchSkipReason: 'provider_disabled',
    }));
    fetchMock.mockResolvedValue(jsonRes({ id: 'sess-1', code: 'code-1' }));

    render(<ConnectDesktopButton deviceId="dev-3" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('disabled'),
        }),
      );
    });
  });

  it('does NOT toast when the launcher fires normally (hasRemoteAccessLauncher=true)', async () => {
    // Normal launcher path — no toast.
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: true,
      remoteAccessLaunchSkipReason: null,
    }));
    fetchMock.mockResolvedValueOnce(jsonRes({
      launchUrl: 'rustdesk://12345?password=x',
      scheme: 'rustdesk',
    }));

    render(<ConnectDesktopButton deviceId="dev-4" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await new Promise((r) => setTimeout(r, 20));
    expect(toastMock).not.toHaveBeenCalled();
  });
});

describe('ConnectDesktopButton — disabled prop gating (issue #2013)', () => {
  beforeEach(() => {
    _resetToastQueueForTests();
    fetchMock.mockReset();
    toastMock.mockReset();
  });

  // The full and compact render variants previously dropped the `disabled` prop
  // on the floor (only iconOnly honored it), so an offline device's button
  // stayed clickable and fired a doomed POST /remote/sessions. These assert all
  // three variants now honor `disabled` and surface `disabledTitle`.
  for (const variant of ['full', 'compact', 'iconOnly'] as const) {
    it(`honors disabled + disabledTitle in the ${variant} variant`, () => {
      render(
        <ConnectDesktopButton
          deviceId="dev-off"
          disabled
          disabledTitle="Device is offline"
          {...(variant === 'compact' ? { compact: true } : {})}
          {...(variant === 'iconOnly' ? { iconOnly: true } : {})}
        />,
      );

      // The compact menuitem (#9025) and the full header button (#9026) use
      // aria-disabled so their reason stays keyboard-reachable; iconOnly keeps
      // native disabled.
      const btn = screen.getByRole(variant === 'compact' ? 'menuitem' : 'button');
      if (variant === 'iconOnly') expect(btn).toBeDisabled();
      else expect(btn).toHaveAttribute('aria-disabled', 'true');
      if (variant === 'full') {
        expect(btn).not.toHaveAttribute('disabled');
        const reason = document.getElementById(btn.getAttribute('aria-describedby') ?? '');
        expect(reason).toHaveTextContent('Device is offline');
      }
      expect(btn).toHaveAttribute('title', 'Device is offline');
    });

    it(`does NOT fire a session request when clicked while disabled (${variant} variant)`, () => {
      render(
        <ConnectDesktopButton
          deviceId="dev-off"
          disabled
          disabledTitle="Device is offline"
          {...(variant === 'compact' ? { compact: true } : {})}
          {...(variant === 'iconOnly' ? { iconOnly: true } : {})}
        />,
      );

      fireEvent.click(screen.getByRole(variant === 'compact' ? 'menuitem' : 'button'));
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  // #11753: the compact menuitem only sets aria-disabled while a connect is in
  // flight, so a second click still reached handleClick and started a second
  // session (a second breeze:// link → a second viewer window).
  for (const variant of ['compact', 'full', 'iconOnly'] as const) {
    it(`starts one connect for a double click while the first is in flight (${variant} variant)`, async () => {
      // The device re-fetch never settles, so the first connect stays in flight.
      fetchMock.mockReturnValue(new Promise<Response>(() => {}));
      render(
        <ConnectDesktopButton
          deviceId="dev-dbl"
          {...(variant === 'compact' ? { compact: true } : {})}
          {...(variant === 'iconOnly' ? { iconOnly: true } : {})}
        />,
      );
      const target =
        variant === 'compact'
          ? screen.getByRole('menuitem')
          : screen.getByRole('button', { name: /connect desktop/i });

      fireEvent.click(target);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      fireEvent.click(target);
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }

  it('stays enabled when not disabled', () => {
    render(<ConnectDesktopButton deviceId="dev-on" disabledTitle="Device is offline" />);
    expect(screen.getByRole('button', { name: /connect desktop/i })).not.toBeDisabled();
  });

  it('shows the no-display tooltip for a Linux headless-server reason', () => {
    render(
      <ConnectDesktopButton
        deviceId="dev-1"
        desktopAccess={{
          mode: 'unavailable',
          loginUiReachable: false,
          virtualDisplayReady: false,
          reason: 'no_display_session',
          checkedAt: '2026-07-17T00:00:00.000Z',
        }}
      />,
    );
    const btn = screen.getByRole('button');
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn.getAttribute('title')).toMatch(/no active graphical session|log in/i);
  });

  // #13515: no agent captures a Wayland session yet, so the tooltip must not
  // send the technician off to update the agent.
  it('says Wayland is not supported yet, without promising a newer agent', () => {
    render(
      <ConnectDesktopButton
        deviceId="dev-1"
        desktopAccess={{
          mode: 'unavailable',
          loginUiReachable: false,
          virtualDisplayReady: false,
          reason: 'wayland_unsupported',
          checkedAt: '2026-12-07T00:00:00.000Z',
        }}
      />,
    );
    const btn = screen.getByRole('button');
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', "Remote desktop isn't supported on Wayland sessions yet");
  });

  it('clears a stale "Connection failed" error and shows the offline tooltip when the device goes offline', async () => {
    // GET /devices/:id (no launcher), then the sessions POST fails — drives the
    // button into its error state while it is still enabled.
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: false,
      remoteAccessLaunchSkipReason: 'no_provider_configured',
    }));
    fetchMock.mockResolvedValue(jsonRes({ error: 'Device is not online' }, false));

    const { rerender } = render(
      <ConnectDesktopButton deviceId="dev-x" disabledTitle="Device is offline" />,
    );
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /connection failed/i })).toBeInTheDocument(),
    );

    // Device flips offline → disabled. The stale error must clear so the offline
    // tooltip is visible rather than the leftover "Connection failed" title.
    rerender(<ConnectDesktopButton deviceId="dev-x" disabled disabledTitle="Device is offline" />);
    const btn = screen.getByRole('button');
    expect(btn).toHaveAttribute('aria-disabled', 'true');
    expect(btn).toHaveAttribute('title', 'Device is offline');
    expect(screen.queryByText(/connection failed/i)).toBeNull();
  });
});

describe('ConnectDesktopButton — viewer-not-installed fallback card', () => {
  const downloadMock = vi.mocked(getViewerDownloadInfo);

  /** Drive the button all the way to the "viewer didn't open" fallback card. */
  async function reachFallbackCard() {
    // Device lookup → no partner launcher, so the built-in WebRTC path runs.
    fetchMock.mockImplementation((path: string) => {
      if (path.startsWith('/devices/')) {
        return Promise.resolve(jsonRes({ desktopAccess: null, hasRemoteAccessLauncher: false }));
      }
      if (path.includes('/desktop-connect-code')) {
        return Promise.resolve(jsonRes({ code: 'code-1' }));
      }
      if (path === '/remote/sessions') {
        return Promise.resolve(jsonRes({ id: 'sess-1' }));
      }
      // The session poll: never leaves 'pending', which is exactly what happens
      // when the OS has no breeze:// handler registered and the deep link is a
      // silent no-op — the #2614 symptom.
      return Promise.resolve(jsonRes({ status: 'pending' }));
    });

    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    // 5 polls × 1.5s before the card appears. Driven by explicit timer advance
    // rather than findByText: the queries poll on real timers, which never tick
    // while fake timers are installed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(screen.getByText(/viewer didn't open/i)).toBeInTheDocument();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    _resetToastQueueForTests();
    fetchMock.mockReset();
    toastMock.mockReset();
    downloadMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('tells Linux users to chmod +x and run the AppImage once', async () => {
    downloadMock.mockReturnValue({
      os: 'linux',
      label: 'Linux',
      url: 'https://example.test/breeze-viewer-linux.AppImage',
      filename: 'breeze-viewer-linux.AppImage',
    });

    await reachFallbackCard();

    // Without this hint the download looks like it did nothing: the browser
    // strips the executable bit, and the AppImage has to be run once before it
    // registers breeze:// — until then this same card returns every attempt.
    expect(screen.getByText(/chmod \+x/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /download for linux/i })).toBeInTheDocument();
  });

  it('names libfuse2t64 for Linux users whose AppImage exits with no window', async () => {
    // Debian 13 / Ubuntu 24.04+ renamed libfuse2 to libfuse2t64 in the t64
    // transition. Telling the user only "chmod +x and run it" leaves them at a
    // silent exit with nothing to search for (issue #3415), and the widely
    // quoted `apt install libfuse2` prints a "selecting libfuse2t64 instead"
    // note that reads like a failure.
    downloadMock.mockReturnValue({
      os: 'linux',
      label: 'Linux',
      url: 'https://example.test/breeze-viewer-linux.AppImage',
      filename: 'breeze-viewer-linux.AppImage',
    });

    await reachFallbackCard();

    expect(screen.getByText(/libfuse2t64/i)).toBeInTheDocument();
    expect(screen.getByText(/--appimage-extract-and-run/i)).toBeInTheDocument();
  });

  it('tells Linux users the viewer cannot open a service-mode device yet', async () => {
    // The Linux viewer has no WebRTC (#9557, #11740), and every Windows agent
    // runs as a service. The limit is stated where the download is offered.
    downloadMock.mockReturnValue({
      os: 'linux',
      label: 'Linux',
      url: 'https://example.test/breeze-viewer-linux.AppImage',
      filename: 'breeze-viewer-linux.AppImage',
    });

    await reachFallbackCard();

    const limitation = screen.getByText(/cannot yet open a remote desktop on a device whose agent runs as a service/i);
    expect(limitation).toBeInTheDocument();
    // Shown before the chmod +x and FUSE hints.
    const firstRun = screen.getByText(/chmod \+x/i);
    expect(
      limitation.compareDocumentPosition(firstRun) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it.each([
    ['macos', 'macOS', 'breeze-viewer-macos.dmg'],
    ['windows', 'Windows', 'breeze-viewer-windows.msi'],
  ] as const)('omits the Linux viewer limitation on %s', async (os, label, filename) => {
    downloadMock.mockReturnValue({
      os,
      label,
      url: `https://example.test/${filename}`,
      filename,
    });

    await reachFallbackCard();

    expect(screen.queryByText(/cannot yet open a remote desktop/i)).toBeNull();
  });

  it('omits the Linux first-run hint on other platforms', async () => {
    downloadMock.mockReturnValue({
      os: 'macos',
      label: 'macOS',
      url: 'https://example.test/breeze-viewer-macos.dmg',
      filename: 'breeze-viewer-macos.dmg',
    });

    await reachFallbackCard();

    expect(screen.getByRole('link', { name: /download for macos/i })).toBeInTheDocument();
    expect(screen.queryByText(/chmod \+x/i)).toBeNull();
    expect(screen.queryByText(/libfuse2t64/i)).toBeNull();
  });

  it('renders the restored fallback copy, not the humanized key placeholders', async () => {
    // Regression guard for the i18n extraction that replaced real English with
    // machine-humanized key names ("Title" / "Viewer Description"), which is
    // what the reporter actually saw on screen.
    downloadMock.mockReturnValue({
      os: 'linux',
      label: 'Linux',
      url: 'https://example.test/breeze-viewer-linux.AppImage',
      filename: 'breeze-viewer-linux.AppImage',
    });

    await reachFallbackCard();

    expect(screen.getByText(/if the viewer opened, you can dismiss this/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Viewer Description$/)).toBeNull();
    expect(screen.queryByText(/^Title$/)).toBeNull();
  });
});

describe('ConnectDesktopButton — session creation (#4090)', () => {
  beforeEach(() => {
    _resetToastQueueForTests();
    fetchMock.mockReset();
    toastMock.mockReset();
  });

  it('never fires the unscoped stale-session sweep; the POST does its own device+type cleanup', async () => {
    // Regression for #4090: DELETE /remote/sessions/stale with no deviceId revoked
    // every live session the caller could see (the reporter's Terminal socket got
    // close 4003 "Session revoked"), and racing it against the POST could revoke
    // the brand-new desktop session too. The server already terminates stale
    // rows scoped to device+type inside POST /remote/sessions, so the client
    // sweep is both redundant and destructive.
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: false,
      remoteAccessLaunchSkipReason: 'no_provider_configured',
    }));
    fetchMock.mockResolvedValue(jsonRes({ id: 'sess-1', code: 'code-1', status: 'pending' }));

    render(<ConnectDesktopButton deviceId="dev-4090" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/remote/sessions',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    const staleCalls = fetchMock.mock.calls.filter(([url]) =>
      typeof url === 'string' && url.includes('/remote/sessions/stale'),
    );
    expect(staleCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Revocation-lease capability gate (503 agent_upgrade_required)
// ---------------------------------------------------------------------------

describe('ConnectDesktopButton — agent upgrade required', () => {
  beforeEach(() => {
    _resetToastQueueForTests();
    fetchMock.mockReset();
    toastMock.mockReset();
  });

  function rigUpgradeRequired() {
    // GET /devices/:id — no third-party launcher, so the flow proceeds to
    // POST /remote/sessions.
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: false,
      remoteAccessLaunchSkipReason: null,
    }));
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      json: vi.fn().mockResolvedValue({
        error: 'Remote desktop needs an agent update on this device',
        code: 'agent_upgrade_required',
      }),
    } as unknown as Response);
  }

  it('renders the pending-agent-update reason, distinct from a generic failure', async () => {
    rigUpgradeRequired();

    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('agent update'),
        }),
      );
    });
    // Distinct from "device is offline" and from the generic
    // "Failed to create desktop session": the operator must know this clears
    // on its own within a heartbeat interval.
    const message = toastMock.mock.calls
      .map((call) => (call[0] as { message?: string }).message ?? '')
      .join(' ');
    expect(message).not.toMatch(/offline/i);
    expect(message).not.toMatch(/Failed to create desktop session/i);
    expect(message).toMatch(/Terminal and file transfer are unaffected/i);
  });

  it('does not go on to mint a connect code after the gate refuses', async () => {
    rigUpgradeRequired();

    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalled();
    });
    const calledPaths = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(calledPaths.some((path) => path.includes('desktop-connect-code'))).toBe(false);
  });
});

// D13: runAction swaps in the generic errors:<CODE> catalog text whenever one
// exists (runAction.ts), which would otherwise replace this route's specific
// prose ("Device not found or access denied" -> "Not found",
// "Access to this site denied" -> "Access denied"). The per-call `friendly`
// hook must restore the specific text for these two coded POST
// /remote/sessions failures.
describe('ConnectDesktopButton — session creation errors keep specific prose (sweep D13)', () => {
  beforeEach(() => {
    _resetToastQueueForTests();
    fetchMock.mockReset();
    toastMock.mockReset();
  });

  function rigSessionCreateFailure(status: number, code: string, error: string) {
    fetchMock.mockResolvedValueOnce(jsonRes({
      desktopAccess: null,
      hasRemoteAccessLauncher: false,
      remoteAccessLaunchSkipReason: null,
    }));
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status,
      statusText: 'Error',
      json: vi.fn().mockResolvedValue({ error, code }),
    } as unknown as Response);
  }

  it('shows the specific device-not-found prose, not the generic "Not found" catalog text', async () => {
    rigSessionCreateFailure(404, 'NOT_FOUND', 'Device not found or access denied');

    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('Device not found or access denied') }),
      );
    });
  });

  it('shows the specific site-access-denied prose, not the generic "Access denied" catalog text', async () => {
    rigSessionCreateFailure(403, 'ACCESS_DENIED', 'Access to this site denied');

    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(screen.getByRole('button', { name: /connect desktop/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('Access to this site denied') }),
      );
    });
  });
});
