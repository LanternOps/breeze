import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectDesktopButton from './ConnectDesktopButton';
import { fetchWithAuth } from '../../stores/auth';
import { getAllViewerDownloads, getViewerDownloadInfo, type ViewerDownloadInfo } from '@/lib/viewerDownload';

vi.mock('../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../lib/permissions', () => ({
  usePermissions: () => ({ permissions: [{ resource: 'remote', action: 'access' }], can: () => true }),
}));
vi.mock('@/lib/viewerDownload', () => ({
  detectOS: vi.fn(() => null),
  getViewerDownloadInfo: vi.fn(),
  getAllViewerDownloads: vi.fn(() => []),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;
const viewer = (os: ViewerDownloadInfo['os'], label: string): ViewerDownloadInfo =>
  ({ os, label, filename: `viewer-${os}`, url: `https://downloads.example.com/${os}` });
const WINDOWS = viewer('windows', 'Windows');
const MACOS = viewer('macos', 'macOS');
const LINUX = viewer('linux', 'Linux');

let poll: () => Response | Promise<Response>;
const urls = () => fetchMock.mock.calls.map(([url]) => url);
const count = (url: string) => urls().filter((u) => u === url).length;
const SESSION = '/remote/sessions/s-1';
const title = () => screen.queryByText("Viewer didn't open?");
const main = () => screen.getByRole('button', { name: /^connect desktop/i });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const download = () => screen.getByRole('link', { name: /download for/i });

async function showCard(props: Partial<Parameters<typeof ConnectDesktopButton>[0]> = {}) {
  const view = render(<ConnectDesktopButton deviceId="d-1" {...props} />);
  fireEvent.click(main());
  await pass(8_000);
  expect(title()).toBeInTheDocument();
  return view;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  poll = () => json({ status: 'pending' });
  vi.mocked(getViewerDownloadInfo).mockReturnValue(WINDOWS);
  vi.mocked(getAllViewerDownloads).mockReturnValue([MACOS, WINDOWS, LINUX]);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/devices/d-1') return json({ desktopAccess: null });
    if (url === '/remote/sessions') return json({ id: 's-1' });
    if (url === `${SESSION}/desktop-connect-code`) return json({ code: 'c' });
    if (url === `${SESSION}/end`) return json({});
    if (url === SESSION) return poll();
    throw new Error(`unexpected request ${url}`);
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Connect Desktop without a viewer: the steps', () => {
  it.each([
    [WINDOWS, /follow the installer/i],
    [MACOS, /Applications.*open it once/i],
    [LINUX, /chmod \+x/i],
  ] as const)('download, install, connect again, in this order ($label)', async (info, install) => {
    vi.mocked(getViewerDownloadInfo).mockReturnValue(info);
    await showCard();
    const steps = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(steps).toHaveLength(3);
    expect(within(steps[0]!).getByRole('link', { name: `Download for ${info.label}` })).toHaveAttribute('href', info.url);
    expect(steps[1]).toHaveTextContent(install);
    expect(steps[2]).toHaveTextContent('Press “Connect Desktop” again.');
  });

  it('offers every download where the system is not known, with the same steps', async () => {
    vi.mocked(getViewerDownloadInfo).mockReturnValue(null);
    await showCard();
    const steps = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(within(steps[0]!).getAllByRole('link').map((a) => a.textContent)).toEqual([
      'Download for macOS', 'Download for Windows', 'Download for Linux',
    ]);
    expect(steps[1]).toHaveTextContent(/install/i);
    expect(steps[1]).toHaveTextContent(/chmod \+x/);
    expect(steps[2]).toHaveTextContent('Press “Connect Desktop” again.');
  });

  it('names the menu entry after a pick from the menu, where the main click starts another tool', async () => {
    render(
      <ConnectDesktopButton
        deviceId="d-1"
        remoteAccessProviders={[{ id: 'other', label: 'Other tool', kind: 'protocol' }]}
        remoteAccessDefaultProviderId="other"
      />,
    );
    fireEvent.click(screen.getByTestId('connect-desktop-tool-menu'));
    fireEvent.click(screen.getByTestId('connect-desktop-tool-builtin'));
    await pass(8_000);
    expect(screen.getAllByRole('listitem')[2]).toHaveTextContent('Choose “Built-in viewer” again.');
  });

  it('is announced, and both ways to close it have a name', async () => {
    await showCard();
    expect(screen.getByRole('alert')).toHaveTextContent("Viewer didn't open?");
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(2);
  });
});

describe('Connect Desktop without a viewer: how long the card stays', () => {
  it('stays until the person closes it, and gives the focus back to the button', async () => {
    await showCard();
    await pass(10 * 60_000);
    expect(title()).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!);
    expect(title()).toBeNull();
    expect(main()).toHaveFocus();
    // The viewer may have opened after all: closing the card ends nothing.
    expect(count(`${SESSION}/end`)).toBe(0);
  });

  it.each(['connecting', 'active'])('goes when the session starts late (%s)', async (status) => {
    const connected = vi.fn();
    await showCard({ onConnected: connected });
    poll = () => json({ status });
    await pass(3_000);
    expect(title()).toBeNull();
    expect(connected).toHaveBeenCalledTimes(1);
  });

  it('says so when the person at the device refuses a session that started late', async () => {
    await showCard();
    poll = () => json({ status: 'denied' });
    await pass(3_000);
    expect(title()).toBeNull();
    expect(screen.getByText('Connection denied')).toBeInTheDocument();
  });

  it.each([
    ['ended', { status: 'disconnected' }],
    ['being ended', { status: 'disconnected', terminationPhase: 'pending' }],
  ])('stays when the waiting session was %s without having started', async (_case, answer) => {
    const connected = vi.fn();
    await showCard({ onConnected: connected });
    poll = () => json(answer);
    await pass(3_000);
    const asked = count(SESSION);
    await pass(60_000);
    expect(title()).toBeInTheDocument();
    expect(connected).not.toHaveBeenCalled();
    expect(count(SESSION)).toBe(asked);
  });

  it('keeps asking after a failed answer, and stops once the link can no longer be used', async () => {
    await showCard();
    poll = () => { throw new Error('offline'); };
    await pass(6_000);
    poll = () => json({ status: 'pending' });
    await pass(3 * 60_000);
    const asked = count(SESSION);
    await pass(10 * 60_000);
    expect(count(SESSION)).toBe(asked);
    expect(title()).toBeInTheDocument();
  });

  it('asks nothing more once it is closed or gone, and a late answer changes nothing', async () => {
    const connected = vi.fn();
    const view = await showCard({ onConnected: connected });
    const late = Promise.withResolvers<Response>();
    poll = () => late.promise;
    await pass(3_000);
    fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0]!);
    await act(async () => late.resolve(json({ status: 'denied' })));
    expect(screen.queryByText('Connection denied')).toBeNull();
    expect(connected).not.toHaveBeenCalled();
    const asked = count(SESSION);
    await pass(30_000);
    view.unmount();
    await pass(30_000);
    expect(count(SESSION)).toBe(asked);
  });
});

describe('Connect Desktop without a viewer: the download', () => {
  it('keeps the steps, ends the attempt once and says so', async () => {
    await showCard();
    expect(screen.queryByText(/attempt has ended/i)).toBeNull();
    fireEvent.click(download());
    fireEvent.click(download());
    await pass(0);
    expect(count(`${SESSION}/end`)).toBe(1);
    expect(title()).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('This connection attempt has ended. The last step starts a new one.');
    const asked = count(SESSION);
    await pass(10 * 60_000);
    expect(title()).toBeInTheDocument();
    expect(count(SESSION)).toBe(asked);
  });

  it('the next press of Connect Desktop starts a new attempt, whose card does not call it ended', async () => {
    await showCard();
    // Its answer comes after the next press.
    const late = Promise.withResolvers<Response>();
    poll = () => late.promise;
    fireEvent.click(download());
    fireEvent.click(main());
    poll = () => json({ status: 'pending' });
    await act(async () => late.resolve(json({ status: 'pending' })));
    expect(title()).toBeNull();
    await pass(8_000);
    expect(count('/remote/sessions')).toBe(2);
    expect(title()).toBeInTheDocument();
    expect(screen.queryByText(/attempt has ended/i)).toBeNull();
  });

  it('ends nothing when the session started just before the press, and closes the card instead', async () => {
    const connected = vi.fn();
    await showCard({ onConnected: connected });
    poll = () => json({ status: 'active' });
    fireEvent.click(download());
    await pass(0);
    expect(count(`${SESSION}/end`)).toBe(0);
    expect(title()).toBeNull();
    expect(connected).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no answer', () => { throw new Error('offline'); }],
    ['an error', () => json({ error: 'x' }, 500)],
    ['an answer without a state', () => json({})],
  ])('ends nothing while the state cannot be read (%s), and the next press looks again', async (_case, unreadable) => {
    await showCard();
    poll = unreadable;
    fireEvent.click(download());
    await pass(0);
    expect(count(`${SESSION}/end`)).toBe(0);
    expect(title()).toBeInTheDocument();
    expect(screen.queryByText(/attempt has ended/i)).toBeNull();

    poll = () => json({ status: 'pending' });
    fireEvent.click(download());
    await pass(0);
    expect(count(`${SESSION}/end`)).toBe(1);
    expect(screen.getByRole('status')).toHaveTextContent('This connection attempt has ended.');
  });

  it('a viewer that starts after a press whose answer failed still counts as connected', async () => {
    const connected = vi.fn();
    await showCard({ onConnected: connected });
    poll = () => { throw new Error('offline'); };
    fireEvent.click(download());
    await pass(0);
    poll = () => json({ status: 'active' });
    await pass(3_000);
    expect(title()).toBeNull();
    expect(connected).toHaveBeenCalledTimes(1);
    expect(count(`${SESSION}/end`)).toBe(0);
  });
});

describe('Connect Desktop without a viewer: what stands beside it', () => {
  it('asks nothing more when the button goes while the card is open', async () => {
    const view = await showCard();
    view.unmount();
    const asked = count(SESSION);
    await pass(30_000);
    expect(count(SESSION)).toBe(asked);
  });

  it('the card goes when the button changes to another device', async () => {
    const view = await showCard();
    view.rerender(<ConnectDesktopButton deviceId="d-2" />);
    expect(title()).toBeNull();
    const asked = count(SESSION);
    await pass(30_000);
    expect(count(SESSION)).toBe(asked);
    expect(count(`${SESSION}/end`)).toBe(0);
  });

  it('a hand-off that times out after the button changed to another device shows no card there', async () => {
    const view = render(<ConnectDesktopButton deviceId="d-1" />);
    fireEvent.click(main());
    await pass(3_000);
    view.rerender(<ConnectDesktopButton deviceId="d-2" />);
    await pass(10_000);
    expect(title()).toBeNull();
    expect(main()).toBeEnabled();
  });

  it('a VNC hand-off from the login-window card keeps its own card', async () => {
    await showCard({ remoteAccessPolicy: { webrtcDesktop: true, vncRelay: true } as never });
    poll = () => json({ status: 'failed', errorMessage: 'refused (login_window): sign in first' });
    await pass(3_000);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/tunnels') return json({ id: 't-1' });
      if (url === '/tunnels/t-1/connect-code') return json({ code: 'v' });
      if (url === '/tunnels/t-1') return json({ status: 'pending' });
      return answer(url, init);
    });
    fireEvent.click(screen.getByRole('button', { name: /connect with VNC Relay/i }));
    await pass(8_000);
    expect(screen.getByRole('button', { name: 'Open in Browser' })).toBeInTheDocument();
    await pass(10_000);
    expect(screen.getByRole('button', { name: 'Open in Browser' })).toBeInTheDocument();
  });
});

describe('Connect Desktop a second time', () => {
  const vncCard = () => screen.queryByRole('button', { name: 'Open in Browser' });

  /** A start over VNC that nothing picks up; the device is then reached without VNC. */
  async function showVncCard() {
    let access: object = { mode: 'unavailable', reason: 'unsupported_os' };
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/devices/d-1') return json({ desktopAccess: access });
      if (url === '/tunnels') return json({ id: 't-1' });
      if (url === '/tunnels/t-1/connect-code') return json({ code: 'v' });
      if (url === '/tunnels/t-1') return json({ status: 'pending' });
      return answer(url, init);
    });
    render(<ConnectDesktopButton deviceId="d-1" remoteAccessPolicy={{ webrtcDesktop: true, vncRelay: true } as never} />);
    fireEvent.click(main());
    await pass(8_000);
    expect(vncCard()).toBeInTheDocument();
    access = { mode: 'available' };
  }

  it('shows the card of the second start, not the VNC card of the first', async () => {
    await showVncCard();
    fireEvent.click(main());
    await pass(8_000);
    expect(title()).toBeInTheDocument();
    expect(vncCard()).toBeNull();
    expect(download()).toBeInTheDocument();
  });

  it('the time limit of the first card does not close the second', async () => {
    await showVncCard();
    await pass(15_000);
    fireEvent.click(main());
    await pass(60_000);
    expect(title()).toBeInTheDocument();
    expect(download()).toBeInTheDocument();
  });
});

describe('the card beside the edge of a narrow pane', () => {
  const PANE = 16;
  /** A pane that cuts what stands out of it, and the card where its button puts it. */
  const layout = (cardLeft: number) =>
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'pane') return new DOMRect(PANE, 0, 328, 700);
      const moved = -Number.parseFloat(this.style.right || '0');
      return new DOMRect(cardLeft + moved, 0, 288, 300);
    });
  const showInPane = async () => {
    render(<div data-testid="pane" style={{ overflowX: 'hidden' }}><ConnectDesktopButton deviceId="d-1" /></div>);
    fireEvent.click(main());
    await pass(8_000);
    return title()!.closest<HTMLElement>('.absolute')!;
  };

  it('moves to the right until nothing of it is cut, and again when the window changes', async () => {
    layout(3);
    const card = await showInPane();
    expect(card.getBoundingClientRect().left).toBe(PANE + 8);
    layout(-20);
    fireEvent(window, new Event('resize'));
    expect(card.getBoundingClientRect().left).toBe(PANE + 8);
  });

  it('stays under its button where it has room', async () => {
    layout(200);
    expect((await showInPane()).style.right).toBe('');
  });
});
