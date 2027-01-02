import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Deterministic UA so detectPlatform() resolves to 'windows' and the installer
// tab is the active one — on Linux CI the component would open on the CLI tab
// and the download button would not be mounted at all.
Object.defineProperty(window.navigator, 'userAgent', {
  configurable: true,
  value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 jsdom/test',
});

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({
  showToast: vi.fn(),
}));

import EnrollDeviceStep from './EnrollDeviceStep';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);


const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    headers: { get: () => null },
    json: vi.fn().mockResolvedValue(payload),
    blob: vi.fn().mockResolvedValue(new Blob(['binary'])),
  }) as unknown as Response;

global.URL.createObjectURL = vi.fn(() => 'blob:http://localhost/fake');
global.URL.revokeObjectURL = vi.fn();

function mockHappyPath() {
  fetchWithAuthMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url === '/enrollment-keys/add-device-parent') {
      return makeJsonResponse({ id: 'key-abc', key: 'raw-key' }, true, 201);
    }
    if (url.startsWith('/enrollment-keys/key-abc/installer/')) {
      return makeJsonResponse(null, true);
    }
    return makeJsonResponse({}, false, 404);
  });
}

/**
 * #2992 — guided setup mints its installer through the same two-step flow as
 * the Add Device modal: POST /enrollment-keys/add-device-parent for the site's parent, then
 * GET /enrollment-keys/:id/installer/:platform?count=N.
 *
 * The device count belongs on the bootstrap token that the second call mints,
 * NOT on the parent key: `max_usage` is an enforced enrollment budget
 * (/agents/enroll matches on usage_count < max_usage), so writing a device
 * count there to fix the Enrollment Keys display would widen a live
 * credential. The list route reads the token instead.
 */
describe('EnrollDeviceStep — installer device count (#2992)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the device count to the installer route, not the key budget', async () => {
    mockHappyPath();

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);

    fireEvent.change(screen.getByTestId('setup-device-count'), { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('setup-download-installer'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });

    const createCall = fetchWithAuthMock.mock.calls[0];
    expect(String(createCall[0])).toBe('/enrollment-keys/add-device-parent');
    const createBody = JSON.parse((createCall[1] as RequestInit).body as string);
    expect(createBody.siteId).toBe('site-1');
    expect(createBody.orgId).toBe('org-1');
    // Never the parent key's budget — that column gates real enrollments.
    expect(createBody.maxUsage).toBeUndefined();

    // The count drives the installer (bootstrap token) cap, and only that.
    expect(String(fetchWithAuthMock.mock.calls[1][0])).toContain('count=12');
  });

  // The field has no `step` and isn't inside a <form>, so "4.5" is reachable.
  // The download route bounds `count` to an int; sending a fraction 400s with
  // a wire field name the operator has never seen.
  it('rounds a fractional device count before either mint route sees it', async () => {
    mockHappyPath();

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);

    fireEvent.change(screen.getByTestId('setup-device-count'), { target: { value: '4.5' } });
    fireEvent.click(screen.getByTestId('setup-download-installer'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });

    expect(String(fetchWithAuthMock.mock.calls[1][0])).toContain('count=5');
  });

  // #7217 — the parent key is minted for this one installer. If the build
  // fails the server must discard it rather than leave a live key behind.
  it('asks the installer route to discard its parent key on failure', async () => {
    mockHappyPath();

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
    fireEvent.click(screen.getByTestId('setup-download-installer'));

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledTimes(2);
    });
    expect(String(fetchWithAuthMock.mock.calls[1][0])).toContain('discardKeyOnFailure=1');
  });

  // #7345 — a reused site parent already backs earlier installers; a failed
  // build must never ask for it to be discarded.
  it('never asks to discard a reused parent', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/enrollment-keys/add-device-parent') {
        return makeJsonResponse({ id: 'key-abc', reused: true }, true, 200);
      }
      if (url.startsWith('/enrollment-keys/key-abc/installer')) {
        return makeJsonResponse({ shortUrl: 'https://x/s/abc' }, true);
      }
      return makeJsonResponse({}, false, 404);
    });

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
    fireEvent.click(screen.getByTestId('setup-download-installer'));
    await waitFor(() => expect(fetchWithAuthMock).toHaveBeenCalledTimes(2));
    expect(String(fetchWithAuthMock.mock.calls[1][0])).not.toContain('discardKeyOnFailure');
  });
});

/**
 * #7628 — the CLI tab used to render the install command with a literal
 * "<TOKEN>" while the onboarding token was loading or after the mint failed,
 * and the copy button copied it. That command fails enrollment with
 * enrollment_key_not_found (exit 11).
 */
describe('EnrollDeviceStep — CLI command needs a real token (#7628)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('shows no command and no copy button when the token mint fails', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'nope' }, false, 500));

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
    fireEvent.click(screen.getByText('CLI Commands'));

    await waitFor(() => {
      expect(screen.getByText('nope')).toBeDefined();
    });
    expect(screen.queryByText(/<TOKEN>/)).toBeNull();
    expect(screen.queryByTestId('setup-cli-command')).toBeNull();
    expect(screen.queryByTestId('setup-cli-copy-command')).toBeNull();
    expect(screen.getByTestId('setup-cli-command-needs-token')).toBeDefined();
  });

  it('shows no command while the token is still being minted', () => {
    fetchWithAuthMock.mockReturnValue(new Promise<Response>(() => {}));

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
    fireEvent.click(screen.getByText('CLI Commands'));

    expect(screen.queryByText(/<TOKEN>/)).toBeNull();
    expect(screen.queryByTestId('setup-cli-copy-command')).toBeNull();
    expect(screen.getByTestId('setup-cli-command-needs-token')).toBeDefined();
  });

  it('shows and copies the real command once the token exists', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({ token: 'wizard-token-1', enrollmentSecret: 'sec' })
    );

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
    fireEvent.click(screen.getByText('CLI Commands'));

    const command = await screen.findByTestId('setup-cli-command');
    expect(command.textContent).toContain('wizard-token-1');
    expect(screen.queryByTestId('setup-cli-command-needs-token')).toBeNull();

    fireEvent.click(screen.getByTestId('setup-cli-copy-command'));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(command.textContent);
    });
  });
});

/**
 * #8120 — the command used the build-time PUBLIC_API_URL (empty in the
 * published image) or the page origin, which is the dashboard host on split
 * dashboard/API deployments. The server's runtime URL wins when it sends one.
 */
describe('EnrollDeviceStep — CLI command server URL (#8120)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('builds the command from the serverUrl the token route returns', async () => {
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({ token: 'wizard-token-2', serverUrl: 'https://agents.example.test' })
    );

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
    fireEvent.click(screen.getByText('CLI Commands'));

    const command = await screen.findByTestId('setup-cli-command');
    expect(command.textContent).toContain('https://agents.example.test');
    expect(command.textContent).not.toContain(window.location.origin);
  });

  it('falls back to the page origin when the server sends no serverUrl', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ token: 'wizard-token-3' }));

    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
    fireEvent.click(screen.getByText('CLI Commands'));
    fireEvent.click(screen.getByRole('button', { name: 'Linux' }));

    const command = await screen.findByTestId('setup-cli-command');
    expect(command.textContent).toContain(window.location.origin);
  });
});

/**
 * #14905: the step said "24 hours" for everything, while a token lasts 30 days
 * when nobody asks for less. Each date comes from the answer that made the thing.
 */
describe('EnrollDeviceStep: how long a token and a link work', () => {
  const TOKEN_ENDS = '2031-03-04T10:00:00.000Z';
  const LINK_ENDS = '2031-05-06T10:00:00.000Z';
  /** One answer to each link request, in order. */
  let links: unknown[];

  beforeEach(() => {
    vi.clearAllMocks();
    links = [{ shortUrl: 'https://example.com/s/abc', expiresAt: LINK_ENDS }];
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/devices/onboarding-token') return makeJsonResponse({ token: 'wizard-token', expiresAt: TOKEN_ENDS });
      if (url === '/enrollment-keys/add-device-parent') return makeJsonResponse({ id: 'key-abc', reused: true });
      if (url.includes('/installer-link')) {
        const link = links.shift();
        return link ? makeJsonResponse(link) : makeJsonResponse({ error: 'No link today' }, false, 500);
      }
      return makeJsonResponse({}, false, 404);
    });
    render(<EnrollDeviceStep orgId="org-1" siteId="site-1" onFinish={vi.fn()} />);
  });

  it('names no lifetime before anything was made', () => {
    expect(screen.queryByText(/24 hours/)).toBeNull();
    expect(screen.queryByTestId('setup-token-expiry')).toBeNull();
    expect(screen.queryByTestId('setup-link-expiry')).toBeNull();
  });

  it('shows the date of the token', async () => {
    fireEvent.click(screen.getByText('CLI Commands'));
    expect(await screen.findByTestId('setup-token-expiry')).toHaveTextContent(formatDateTime(TOKEN_ENDS));
    expect(screen.queryByText(/24 hours/)).toBeNull();
  });

  it('shows the date of the link, and drops it when the next link fails', async () => {
    fireEvent.click(screen.getByText('Generate Shareable Link'));
    expect(await screen.findByTestId('setup-link-expiry')).toHaveTextContent(formatDateTime(LINK_ENDS));

    fireEvent.click(screen.getByText('Generate Shareable Link'));
    expect(await screen.findByText('No link today')).toBeInTheDocument();
    expect(screen.queryByTestId('setup-link-expiry')).toBeNull();
  });

  it.each([undefined, null, '', 'soon'])('says nothing about the date when the answer has none (%j)', async (expiresAt) => {
    links = [{ shortUrl: 'https://example.com/s/abc', expiresAt }];
    fireEvent.click(screen.getByText('Generate Shareable Link'));
    expect(await screen.findByDisplayValue('https://example.com/s/abc')).toBeInTheDocument();
    expect(screen.queryByTestId('setup-link-expiry')).toBeNull();
  });
});
