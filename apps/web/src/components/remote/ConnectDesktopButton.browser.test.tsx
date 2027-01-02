import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ConnectDesktopButton, { type RemoteToolOption } from './ConnectDesktopButton';
import { fetchWithAuth } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { useSharedPreflight } from '../../lib/remoteDesktop/sharedPreflight';
import { showToast } from '../shared/Toast';

const preflight = vi.hoisted(() => ({ start: vi.fn() }));
const grants = vi.hoisted(() => ({ remote: true }));

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: () => grants.remote }),
}));
vi.mock('../../lib/remoteDesktop/sharedPreflight', async () => {
  const { create } = await import('zustand');
  return { useSharedPreflight: create(() => ({ state: 'pending' })), startSharedPreflight: preflight.start };
});
vi.mock('../shared/Toast', async () => ({
  ...(await vi.importActual<typeof import('../shared/Toast')>('../shared/Toast')),
  showToast: vi.fn(),
}));
vi.mock('./SessionPickerModal', () => ({
  default: ({ isOpen, onSelect, onSelectSignInScreen, onClose }: { isOpen: boolean; onSelect: (id: number) => void; onSelectSignInScreen: () => void; onClose: () => void }) =>
    isOpen ? (
      <>
        <button type="button" onClick={() => { onSelect(3); onClose(); }}>pick session 3</button>
        <button type="button" onClick={() => { onSelectSignInScreen(); onClose(); }}>pick sign-in screen</button>
        <button type="button" onClick={onClose}>cancel</button>
      </>
    ) : null,
}));

const fetchMock = vi.mocked(fetchWithAuth);
const initialFeatures = useFeaturesStore.getInitialState();
const TOOLS: RemoteToolOption[] = [
  { id: 'rustdesk', label: 'RustDesk', kind: 'protocol' },
  { id: 'sc', label: 'ScreenConnect', kind: 'web' },
];
const ADDRESS = /^\/remote\/desktop\/[^?#]+(#ws=\d+)?$/;
const TAB = ['_blank', 'noopener,noreferrer'];

let openSpy: ReturnType<typeof vi.spyOn>;
/** What happened, in order: requests and opened tabs. */
let log: string[];
let deepLinks: string[];

const res = (body: unknown, status = 200) =>
  ({ ok: status < 300, status, json: async () => body }) as unknown as Response;

function flag(state: 'on' | 'off' | 'unknown' | 'unreadable') {
  const known = state === 'on' || state === 'off';
  useFeaturesStore.setState({
    // While not known, a value from before must not count.
    features: { ...initialFeatures.features, browserDesktop: state === 'on' || state === 'unknown' },
    loaded: state !== 'unknown',
    configOk: known,
  });
}
const platform = (value: string) => vi.spyOn(navigator, 'platform', 'get').mockReturnValue(value);
const main = () => screen.getByRole('button', { name: /connect desktop/i });
const openMenu = () => {
  fireEvent.click(screen.getByRole('button', { name: /choose how to connect/i }));
  return within(screen.getByRole('menu'));
};
const items = () => openMenu().getAllByRole('menuitem').map((item) => item.textContent);

beforeEach(() => {
  log = [];
  deepLinks = [];
  grants.remote = true;
  preflight.start.mockReset();
  useSharedPreflight.setState({ state: 'pending' });
  vi.mocked(showToast).mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (path) => {
    log.push(String(path));
    if (path === '/remote/sessions') return res({ id: 'sess-1' });
    if (String(path).endsWith('/desktop-connect-code')) return res({ code: 'secret-code' });
    if (path === '/remote/sessions/sess-1') return res({ status: 'pending' });
    return res({});
  });
  // What the browser answers for `noopener`, whether or not it opened the tab.
  openSpy = vi.spyOn(window, 'open').mockImplementation((url) => { log.push(`open ${String(url)}`); return null; });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    deepLinks.push(this.getAttribute('href') ?? '');
  });
  platform('Win32');
  flag('on');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  useFeaturesStore.setState(initialFeatures, true);
});

describe('Open in browser: the menu', () => {
  it('Open in browser calls window.open synchronously with /remote/desktop/<id> and no code', () => {
    render(<ConnectDesktopButton deviceId="dev-1" />);
    const menu = openMenu();
    expect(menu.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Built-in viewer', 'Open in browser']);
    fireEvent.click(menu.getByTestId('connect-desktop-tool-browser'));

    // No await in this test up to here: the browser would block the tab otherwise.
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1', ...TAB]]);
    expect(String(openSpy.mock.calls[0]![0])).toMatch(ADDRESS);
  });

  it('no POST /remote/sessions from the dashboard on the browser path, and no error for the null it returns', async () => {
    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(deepLinks).toEqual([]);
    expect(main()).toBeEnabled();
  });

  it('comes after the third-party tools and the built-in viewer', () => {
    render(<ConnectDesktopButton deviceId="dev-1" remoteAccessProviders={TOOLS} remoteAccessDefaultProviderId="rustdesk" />);
    expect(items()).toEqual([expect.stringContaining('ScreenConnect'), 'Built-in viewer', 'Open in browser']);
  });

  it('is disabled with a reason where the browser cannot show it', () => {
    useSharedPreflight.setState({ state: 'unsupported' });
    render(<ConnectDesktopButton deviceId="dev-1" />);
    const item = openMenu().getByTestId('connect-desktop-tool-browser');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAccessibleDescription("This browser can't show the remote desktop.");
    fireEvent.click(item);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('the built-in viewer still opens from the menu', async () => {
    platform('Linux x86_64');
    render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool />);
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-builtin'));
    await waitFor(() => expect(deepLinks[0]).toMatch(/^breeze:\/\/connect\?session=sess-1/));
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe('Open in browser: the main click', () => {
  it.each(['Win32', 'MacIntel'])('opens the built-in viewer on %s', async (value) => {
    platform(value);
    render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool />);
    expect(main()).toHaveAttribute('title', 'Connect with the built-in viewer');
    fireEvent.click(main());
    await waitFor(() => expect(deepLinks).toHaveLength(1));
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('opens the browser on Linux, inside the click and without a request', async () => {
    platform('Linux x86_64');
    render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool />);
    expect(main()).toHaveAttribute('title', 'Connect in the browser');
    fireEvent.click(main());
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1', ...TAB]]);
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The viewer runs on computers only, so a phone is never sent there first.
  describe.each([
    ['Android', 'Linux armv81', 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/125.0.0.0 Mobile Safari/537.36'],
    ['iPhone', 'iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Mobile/15E148 Safari/604.1'],
  ])('on a phone (%s)', (_, value, userAgent) => {
    beforeEach(() => {
      platform(value);
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    });

    it('opens the browser when that is allowed', () => {
      render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool />);
      expect(main()).toHaveAttribute('title', 'Connect in the browser');
      fireEvent.click(main());
      expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1', ...TAB]]);
    });

    it('otherwise the card lists every download', async () => {
      vi.useFakeTimers();
      flag('off');
      render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool />);
      fireEvent.click(main());
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['Download for macOS', 'Download for Windows', 'Download for Linux']);
      expect(openSpy).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['the main button', {}, 'Connect in the browser'],
    ['the main compact button', { compact: true }, 'Connect in the browser'],
    ['the main icon', { iconOnly: true }, 'Connect in the browser'],
  ])('a double click on %s opens one tab, and Enter opens another', (_, props, title) => {
    platform('Linux x86_64');
    render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool {...props} />);
    const button = screen.getByTitle(title);
    fireEvent.click(button, { detail: 1 });
    fireEvent.click(button, { detail: 2 });
    expect(openSpy).toHaveBeenCalledTimes(1);
    // The browser reports 0 for a click by keyboard.
    fireEvent.click(button, { detail: 0 });
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it.each([{ compact: true }, { iconOnly: true }])('a double click on the entry beside %o opens one tab too', (variant) => {
    render(<ConnectDesktopButton deviceId="dev-1" {...variant} />);
    const entry = screen.getByTestId('connect-desktop-tool-browser');
    fireEvent.click(entry, { detail: 1 });
    fireEvent.click(entry, { detail: 2 });
    expect(openSpy).toHaveBeenCalledTimes(1);
    fireEvent.click(entry, { detail: 0 });
    expect(openSpy).toHaveBeenCalledTimes(2);
  });

  it('a second click that opens no tab counts as before', async () => {
    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(main(), { detail: 2 });
    await waitFor(() => expect(deepLinks).toHaveLength(1));
  });

  it('has no title when the default tool is not known', () => {
    render(<ConnectDesktopButton deviceId="dev-1" />);
    expect(openMenu().getByTestId('connect-desktop-tool-browser')).toBeInTheDocument();
    expect(main()).not.toHaveAttribute('title');
  });

  it('opens the built-in viewer on Linux once the check said no', async () => {
    platform('Linux x86_64');
    useSharedPreflight.setState({ state: 'unsupported' });
    render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool />);
    fireEvent.click(main());
    await waitFor(() => expect(deepLinks).toHaveLength(1));
    expect(openSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['a default tool', { remoteAccessProviders: TOOLS, remoteAccessDefaultProviderId: 'rustdesk' }],
    ['a default tool the screen does not know about', {}],
  ])('asks the server first on Linux with %s', async (_, props) => {
    platform('Linux x86_64');
    fetchMock.mockImplementation(async (path) => (String(path).endsWith('/remote-access-launch')
      ? res({ launchUrl: 'rustdesk://1' })
      : res({ hasRemoteAccessLauncher: true })));
    render(<ConnectDesktopButton deviceId="dev-1" {...props} />);
    fireEvent.click(main());
    await waitFor(() => expect(deepLinks).toEqual(['rustdesk://1']));
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('clears an earlier failure', async () => {
    fetchMock.mockImplementation(async () => { throw new Error('down'); });
    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(main());
    await screen.findByText('Connection failed');
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    expect(main()).toBeInTheDocument();
  });
});

describe('Open in browser: a host with several sessions', () => {
  const open = () => {
    render(<ConnectDesktopButton deviceId="dev-1" helperLifecycleMode="on-demand" noDefaultTool />);
  };

  it('RDS: picker confirm opens #ws=<n>', () => {
    open();
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    expect(openSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('pick session 3'));
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1#ws=3', ...TAB]]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText('pick session 3')).not.toBeInTheDocument();
  });

  it('the sign-in screen has no session number', () => {
    open();
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    fireEvent.click(screen.getByText('pick sign-in screen'));
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1', ...TAB]]);
  });

  it('the main click on Linux asks for the session first', () => {
    platform('Linux x86_64');
    open();
    fireEvent.click(main());
    expect(openSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('pick session 3'));
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1#ws=3', ...TAB]]);
  });

  it('the card of a viewer that did not open waits for the pick, which ends its session', async () => {
    vi.useFakeTimers();
    open();
    fireEvent.click(main());
    fireEvent.click(screen.getByText('pick session 3'));
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    log = [];
    fireEvent.click(screen.getByText('pick session 3'));
    await act(async () => {});
    expect(log).toEqual(['/remote/sessions/sess-1', 'open /remote/desktop/dev-1#ws=3', '/remote/sessions/sess-1/end']);
  });

  it('the card still stays once the picker is cancelled', async () => {
    vi.useFakeTimers();
    open();
    fireEvent.click(main());
    fireEvent.click(screen.getByText('pick session 3'));
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    fireEvent.click(screen.getByText('cancel'));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText("Viewer didn't open?")).toBeInTheDocument();
  });

  it('the card stays where the owner lets the person close it, and a tab is no connect to wait for', async () => {
    vi.useFakeTimers();
    const preparing = vi.fn();
    render(<ConnectDesktopButton deviceId="dev-1" helperLifecycleMode="on-demand" onPreparingChange={preparing} />);
    fireEvent.click(main());
    fireEvent.click(screen.getByText('pick session 3'));
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(preparing.mock.calls).toEqual([[true], [false]]);
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    fireEvent.click(screen.getByText('cancel'));
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    fireEvent.click(screen.getByTestId('connect-desktop-fallback-browser'));
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Viewer didn't open?")).not.toBeInTheDocument();
    expect(preparing).toHaveBeenCalledTimes(2);
  });

  it('a browser choice that was cancelled does not stick to the next main click', async () => {
    open();
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    fireEvent.click(screen.getByText('cancel'));
    expect(openSpy).not.toHaveBeenCalled();
    fireEvent.click(main());
    fireEvent.click(screen.getByText('pick session 3'));
    await waitFor(() => expect(deepLinks[0]).toMatch(/&targetSessionId=3$/));
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe('Open in browser: the viewer did not open', () => {
  /** Drives the hand-off until the card shows. */
  async function failHandOff(props: Partial<Parameters<typeof ConnectDesktopButton>[0]> = {}) {
    vi.useFakeTimers();
    const view = render(<ConnectDesktopButton deviceId="dev-1" {...props} />);
    fireEvent.click(main());
    if (props.helperLifecycleMode) fireEvent.click(screen.getByText('pick session 3'));
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    expect(screen.getByText("Viewer didn't open?")).toBeInTheDocument();
    log = [];
    return view;
  }
  const card = () => screen.queryByTestId('connect-desktop-fallback-browser');

  it('fallback card Open in browser opens the tab and ends the session that still waits', async () => {
    await failHandOff();
    fireEvent.click(card()!);
    // The tab opens in the same click; the session ends once it was read that it still waits.
    expect(log).toEqual(['/remote/sessions/sess-1', 'open /remote/desktop/dev-1']);
    await act(async () => {});
    expect(log.slice(2)).toEqual(['/remote/sessions/sess-1/end']);
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1', ...TAB]]);
    expect(screen.queryByText("Viewer didn't open?")).not.toBeInTheDocument();
  });

  it.each([
    ['cannot be read', () => res({ error: 'x' }, 500)],
    ['says that the viewer has started', () => res({ status: 'active' })],
  ])('opens the tab and ends nothing when the state %s', async (_case, answer) => {
    await failHandOff();
    fetchMock.mockImplementation(async (path) => { log.push(String(path)); return answer(); });
    fireEvent.click(card()!);
    await act(async () => {});
    expect(log).toEqual(['/remote/sessions/sess-1', 'open /remote/desktop/dev-1']);
  });

  it('opens the tab also when ending fails', async () => {
    await failHandOff();
    fetchMock.mockImplementation(async (path) => {
      log.push(String(path));
      if (String(path).endsWith('/end')) throw new Error('offline');
      return res({ status: 'pending' });
    });
    fireEvent.click(card()!);
    expect(openSpy).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(log).toContain('/remote/sessions/sess-1/end');
    expect(showToast).not.toHaveBeenCalled();
  });

  it('keeps the session the technician picked', async () => {
    await failHandOff({ helperLifecycleMode: 'on-demand' });
    fireEvent.click(card()!);
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1#ws=3', ...TAB]]);
  });

  it('the menu ends the pending session too, once', async () => {
    await failHandOff();
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    await act(async () => {});
    expect(log).toEqual(['/remote/sessions/sess-1', 'open /remote/desktop/dev-1', '/remote/sessions/sess-1/end']);
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    await act(async () => {});
    expect(log.slice(3)).toEqual(['open /remote/desktop/dev-1']);
  });

  it('never ends a session the viewer took over', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async (path) => {
      log.push(String(path));
      if (path === '/remote/sessions') return res({ id: 'sess-1' });
      return String(path).endsWith('code') ? res({ code: 'c' }) : res({ status: 'active' });
    });
    render(<ConnectDesktopButton deviceId="dev-1" />);
    fireEvent.click(main());
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
    expect(log.filter((entry) => entry.endsWith('/end'))).toEqual([]);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  describe('the card of a VNC hand-off', () => {
    const policy = { webrtcDesktop: true, vncRelay: true } as never;

    /** One live WebRTC session, then a hand-off over VNC that nothing picks up. */
    async function failVncHandOff(props: Partial<Parameters<typeof ConnectDesktopButton>[0]> = {}) {
      vi.useFakeTimers();
      let access: object = { mode: 'available' };
      fetchMock.mockImplementation(async (path) => {
        log.push(String(path));
        if (path === '/devices/dev-1') return res({ desktopAccess: access });
        if (path === '/remote/sessions') return res({ id: 'sess-1' });
        if (path === '/remote/sessions/sess-1') return res({ status: 'active' });
        if (path === '/tunnels') return res({ id: 'tun-1' });
        if (path === '/tunnels/tun-1') return res({ status: 'pending' });
        return res({ code: 'c' });
      });
      render(<ConnectDesktopButton deviceId="dev-1" remoteAccessPolicy={policy} {...props} />);
      const connect = () => {
        fireEvent.click(main());
        if (props.helperLifecycleMode) fireEvent.click(screen.getByText('pick session 3'));
      };
      connect();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      access = { mode: 'unavailable', reason: 'unsupported_os' };
      connect();
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(deepLinks).toEqual([expect.stringMatching(/^breeze:\/\/connect/), expect.stringMatching(/^breeze:\/\/vnc/)]);
      expect(screen.getByText("Viewer didn't open?")).toBeInTheDocument();
      log = [];
    }

    it('the wait for a viewer ends when the button goes to another device, and its card never shows there', async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(async (path) => {
        log.push(String(path));
        if (String(path).startsWith('/devices/')) return res({ desktopAccess: { mode: 'unavailable', reason: 'unsupported_os' } });
        if (path === '/tunnels') return res({ id: 'tun-1' });
        if (path === '/tunnels/tun-1') return res({ status: 'pending' });
        return res({ code: 'c' });
      });
      const button = (deviceId: string) => <ConnectDesktopButton deviceId={deviceId} remoteAccessPolicy={policy} />;
      const { rerender } = render(button('dev-1'));
      fireEvent.click(main());
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      const polls = () => log.filter((path) => path === '/tunnels/tun-1').length;
      expect(polls()).toBe(1);
      rerender(button('dev-2'));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(main()).toBeEnabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.queryByText("Viewer didn't open?")).toBeNull();
      expect(polls()).toBe(1);
    });

    it('Open in browser never ends the earlier live session', async () => {
      await failVncHandOff();
      fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
      await act(async () => {});
      expect(log).toEqual(['open /remote/desktop/dev-1']);
      // The tab is a new start: the card of the earlier one goes.
      expect(screen.queryByText("Viewer didn't open?")).not.toBeInTheDocument();
    });

    it('goes with the pick of a session for the browser', async () => {
      await failVncHandOff({ helperLifecycleMode: 'on-demand' });
      fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(screen.getByText("Viewer didn't open?")).toBeInTheDocument();
      fireEvent.click(screen.getByText('pick session 3'));
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("Viewer didn't open?")).not.toBeInTheDocument();
    });

    it('closes by itself after "cancel" in the picker', async () => {
      await failVncHandOff({ helperLifecycleMode: 'on-demand' });
      fireEvent.click(openMenu().getByTestId('connect-desktop-tool-browser'));
      fireEvent.click(screen.getByText('cancel'));
      await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
      expect(screen.getByText("Viewer didn't open?")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(screen.queryByText("Viewer didn't open?")).not.toBeInTheDocument();
    });
  });

  it('has no such button when the browser cannot show it, the flag is off, or the device went offline', async () => {
    const view = await failHandOff();
    expect(card()).toBeInTheDocument();
    act(() => useSharedPreflight.setState({ state: 'unsupported' }));
    expect(card()).not.toBeInTheDocument();
    act(() => useSharedPreflight.setState({ state: 'ok' }));
    expect(card()).toBeInTheDocument();
    view.rerender(<ConnectDesktopButton deviceId="dev-1" disabled />);
    expect(card()).not.toBeInTheDocument();
    view.rerender(<ConnectDesktopButton deviceId="dev-1" />);
    act(() => flag('off'));
    expect(screen.getByText("Viewer didn't open?")).toBeInTheDocument();
    expect(card()).not.toBeInTheDocument();
  });
});

describe('Open in browser: compact and icon', () => {
  it('compact variant lists Open in browser', () => {
    render(<ConnectDesktopButton deviceId="dev-1" compact />);
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
      expect.stringContaining('Connect Desktop'), 'Open in browser',
    ]);
    fireEvent.click(screen.getByTestId('connect-desktop-tool-browser'));
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1', ...TAB]]);
  });

  it('the icon variant has a second, named icon', () => {
    render(<ConnectDesktopButton deviceId="dev-1" iconOnly />);
    fireEvent.click(screen.getByRole('button', { name: 'Open in browser' }));
    expect(openSpy.mock.calls).toEqual([['/remote/desktop/dev-1', ...TAB]]);
  });

  it.each([{ compact: true }, { iconOnly: true }])('on Linux %o connects in the browser and offers the built-in viewer', async (variant) => {
    platform('Linux x86_64');
    render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool {...variant} />);
    fireEvent.click(screen.getByTitle('Connect in the browser'));
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('connect-desktop-tool-browser')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('connect-desktop-tool-builtin'));
    await waitFor(() => expect(deepLinks).toHaveLength(1));
  });

  it.each([{ compact: true }, { iconOnly: true }])('%o names the reason and does nothing where the browser cannot show it', (variant) => {
    useSharedPreflight.setState({ state: 'unsupported' });
    render(<ConnectDesktopButton deviceId="dev-1" {...variant} />);
    const item = screen.getByTestId('connect-desktop-tool-browser');
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAttribute('title', "This browser can't show the remote desktop.");
    fireEvent.click(item);
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe('Open in browser: the entry beside a compact button', () => {
  it('stays in place when the check fails on Linux, with the focus on it', () => {
    platform('Linux x86_64');
    render(<ConnectDesktopButton deviceId="dev-1" compact noDefaultTool />);
    const viewer = screen.getByTestId('connect-desktop-tool-builtin');
    viewer.focus();
    act(() => useSharedPreflight.setState({ state: 'unsupported' }));
    expect(screen.getByTestId('connect-desktop-tool-builtin')).toBe(viewer);
    expect(viewer).toHaveFocus();
    expect(screen.getByTestId('connect-desktop-tool-browser')).toHaveAttribute('aria-disabled', 'true');
  });

  it('is a button that Tab reaches outside a menu', () => {
    render(<ConnectDesktopButton deviceId="dev-1" compact standalone />);
    const entry = screen.getByTestId('connect-desktop-tool-browser');
    expect(entry).not.toHaveAttribute('role');
    expect(entry.tabIndex).toBe(0);
  });

  it('the icon keeps its name when its title is the reason', () => {
    useSharedPreflight.setState({ state: 'unsupported' });
    render(<ConnectDesktopButton deviceId="dev-1" iconOnly />);
    const icon = screen.getByRole('button', { name: 'Open in browser' });
    expect(icon).toHaveAttribute('title', "This browser can't show the remote desktop.");
  });

  it.each([
    ['alone with the browser choice', { standalone: true }, 'on', null, 0],
    ['alone without it', { standalone: true }, 'off', 'menuitem', -1],
    ['alone and disabled', { standalone: true, disabled: true }, 'on', 'menuitem', -1],
    ['in a menu', {}, 'on', 'menuitem', -1],
  ] as const)('Tab and the main compact button %s', (_, props, state, role, tabIndex) => {
    platform('Linux x86_64');
    flag(state);
    const { container } = render(<ConnectDesktopButton deviceId="dev-1" compact noDefaultTool {...props} />);
    const button = container.querySelector('button')!;
    expect(button).toHaveTextContent('Connect Desktop');
    expect(button.getAttribute('role')).toBe(role);
    expect(button.tabIndex).toBe(tabIndex);
  });

  it('the icons differ when the main one opens the browser', () => {
    platform('Linux x86_64');
    const { container } = render(<ConnectDesktopButton deviceId="dev-1" iconOnly noDefaultTool />);
    const icons = [...container.querySelectorAll('svg')].map((icon) => icon.getAttribute('class'));
    expect(icons).toEqual([expect.stringContaining('globe'), expect.stringContaining('monitor')]);
  });
});

describe('Open in browser: never a way around', () => {
  const variants = [{}, { compact: true }, { iconOnly: true }];
  const denied = [
    ['a disabled button', { disabled: true, disabledTitle: 'Device is offline' }],
    ['a headless device', { isHeadless: true }],
    ['a policy that denies remote desktop', { remoteAccessPolicy: { webrtcDesktop: false } as never }],
    ['a desktop that is not available', { desktopAccess: { mode: 'unavailable', reason: 'no_display_session' } as never }],
    ['a device that only VNC reaches', { desktopAccess: { mode: 'unavailable', reason: 'unsupported_os' } as never, remoteAccessPolicy: { webrtcDesktop: true, vncRelay: true } as never }],
  ] as const;

  it.each(denied.flatMap(([name, props]) => variants.map((variant) => [name, { ...props, ...variant }] as const)))('%s: %o', (_, props) => {
    platform('Linux x86_64');
    const { container } = render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool {...props} />);
    expect(container.querySelector('[data-testid^="connect-desktop-tool"]')).toBeNull();
    fireEvent.pointerEnter(container.firstElementChild!);
    for (const button of container.querySelectorAll('button')) fireEvent.click(button);
    expect(openSpy).not.toHaveBeenCalled();
    expect(preflight.start).not.toHaveBeenCalled();
  });

  it.each(variants)('no permission: %o', (variant) => {
    grants.remote = false;
    platform('Linux x86_64');
    const { container } = render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool {...variant} />);
    expect(container.querySelectorAll('button')).toHaveLength(1);
    fireEvent.click(container.querySelector('button')!);
    expect(openSpy).not.toHaveBeenCalled();
  });
});

describe('Open in browser: the media check', () => {
  it.each([{}, { compact: true }, { iconOnly: true }])('%o starts it when the pointer or the focus arrives, not when drawn', (variant) => {
    const { container } = render(<ConnectDesktopButton deviceId="dev-1" {...variant} />);
    expect(preflight.start).not.toHaveBeenCalled();
    fireEvent.pointerEnter(container.firstElementChild!);
    expect(preflight.start).toHaveBeenCalledTimes(1);
    fireEvent.focus(container.querySelector('button')!);
    expect(preflight.start).toHaveBeenCalledTimes(2);
  });

  it('starts it when the menu opens', () => {
    render(<ConnectDesktopButton deviceId="dev-1" />);
    openMenu();
    expect(preflight.start).toHaveBeenCalled();
  });
});

describe('Open in browser: flag off', () => {
  const hosts = [
    {}, { compact: true }, { iconOnly: true }, { disabled: true, disabledTitle: 'Device is offline' },
    { remoteAccessProviders: TOOLS, remoteAccessDefaultProviderId: 'rustdesk' },
    { remoteAccessProviders: TOOLS, remoteAccessDefaultProviderId: null, noDefaultTool: true },
    { compact: true, standalone: true, noDefaultTool: true },
  ];

  /** The markup with the menu open, without React's running ids. */
  function markup(state: 'off' | 'unknown' | 'unreadable', props: object) {
    flag(state);
    const { container } = render(<ConnectDesktopButton deviceId="dev-1" {...props} />);
    fireEvent.pointerEnter(container.firstElementChild!);
    const trigger = screen.queryByRole('button', { name: /choose how to connect/i });
    if (trigger) fireEvent.click(trigger);
    const html = document.body.innerHTML.replace(/_r_\w+_/g, 'id');
    cleanup();
    return html;
  }

  it.each(hosts)('off, unknown and not readable draw the same: %o', (props) => {
    platform('Linux x86_64');
    const off = markup('off', props);
    expect(off).not.toMatch(/browser"/);
    expect(off).not.toContain('Open in browser');
    expect(markup('unknown', props)).toBe(off);
    expect(markup('unreadable', props)).toBe(off);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(preflight.start).not.toHaveBeenCalled();
  });

  it('flag off keeps the menu and the titles of today', () => {
    platform('Linux x86_64');
    flag('off');
    const view = render(<ConnectDesktopButton deviceId="dev-1" remoteAccessProviders={TOOLS} remoteAccessDefaultProviderId="rustdesk" />);
    expect(main()).toHaveAttribute('title', 'Connect with RustDesk');
    expect(items()).toEqual([expect.stringContaining('ScreenConnect'), 'Built-in viewer']);
    view.unmount();
    const compact = render(<ConnectDesktopButton deviceId="dev-1" compact noDefaultTool />);
    expect(compact.container.querySelectorAll('button')).toHaveLength(1);
    expect(compact.container.querySelector('button')).not.toHaveAttribute('title');
    compact.unmount();
    const icon = render(<ConnectDesktopButton deviceId="dev-1" iconOnly noDefaultTool />);
    expect(icon.container.querySelectorAll('button')).toHaveLength(1);
    expect(icon.container.querySelector('button')).toHaveAttribute('title', 'Connect Desktop');
    expect(icon.container.firstElementChild!.className.trim()).toBe('relative');
  });

  it('flag off hides every browser entry, on Linux too', async () => {
    platform('Linux x86_64');
    flag('off');
    render(<ConnectDesktopButton deviceId="dev-1" noDefaultTool />);
    expect(screen.queryByRole('button', { name: /choose how to connect/i })).not.toBeInTheDocument();
    expect(main()).not.toHaveAttribute('title');
    fireEvent.click(main());
    await waitFor(() => expect(deepLinks).toHaveLength(1));
    expect(openSpy).not.toHaveBeenCalled();
    expect(log.slice(0, 3)).toEqual(['/devices/dev-1', '/remote/sessions', '/remote/sessions/sess-1/desktop-connect-code']);
  });
});
