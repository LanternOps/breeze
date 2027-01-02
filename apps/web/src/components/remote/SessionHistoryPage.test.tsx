import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSession } from './SessionHistory';

const sessionState = vi.hoisted(() => ({
  recordingUrl: 'javascript:alert(1)',
  session: {
    id: 'session-1',
    deviceId: 'device-1',
    deviceHostname: 'host-1',
    deviceOsType: 'linux',
    userId: 'user-1',
    userName: 'Alex',
    userEmail: 'alex@example.com',
    type: 'desktop',
    status: 'disconnected',
    durationSeconds: 60,
    bytesTransferred: 1024,
    createdAt: '2026-05-02T10:00:00.000Z',
  } as RemoteSession,
}));

vi.mock('./SessionHistory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./SessionHistory')>()),
  // Stub the child so tests can drive the page's own callbacks directly: an
  // "Open details" button (recording-URL safe-href tests) and an "Export"
  // button that fires the page's real handleExport (CSV export test).
  default: ({
    onViewDetails,
    onExport,
  }: {
    onViewDetails?: (session: RemoteSession) => void;
    onExport?: (query: URLSearchParams) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() => onViewDetails?.({ ...sessionState.session, recordingUrl: sessionState.recordingUrl })}
      >
        Open details
      </button>
      <button type="button" onClick={() => onExport?.(new URLSearchParams({ type: 'terminal', search: 'desk' }))}>
        Export
      </button>
    </div>
  ),
  // Identity so the raw API session shape flows straight into handleExport's
  // CSV row builder.
  normalizeRemoteSession: vi.fn((value: RemoteSession) => value),
}));

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

// The previewable list is pinned here so these cases do not depend on which keys ship as previewable.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['session_recording'] as const),
  };
});

import { showToast } from '../shared/Toast';
import SessionHistoryPage from './SessionHistoryPage';
import { fetchWithAuth } from '@/stores/auth';
import { useFeaturesStore } from '@/stores/featuresStore';
import { resetPartnerPreviewsCache, setPartnerPreviewsSignedIn } from '@/lib/partnerPreviewsCache';

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

function makeJsonResponse(payload: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: vi.fn().mockResolvedValue(payload),
  } as unknown as Response;
}

// The open session stays in the address.
afterEach(() => window.history.replaceState({}, '', '/remote/sessions'));

it('shows the details in a dialog that Escape closes', async () => {
  render(<SessionHistoryPage />);
  fireEvent.click(screen.getByText('Open details'));
  const dialog = await screen.findByRole('dialog', { name: 'Session details' });
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

describe('SessionHistoryPage', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/remote/sessions');
    sessionState.recordingUrl = 'javascript:alert(1)';
    // The Recording section is a hidden feature; these cases cover it once previewed.
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: ['session_recording'] });
  });

  it('shows no Recording section while session_recording is hidden, even for a safe URL', () => {
    useFeaturesStore.setState({ loaded: true, configOk: true, previewFeatures: [] });
    sessionState.recordingUrl = '/recording.mp4';
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));

    expect(screen.queryByRole('link', { name: 'View Recording' })).toBeNull();
    expect(screen.queryByText('Recording')).toBeNull();
  });

  it('does not render unsafe recording URLs as links', () => {
    render(<SessionHistoryPage />);

    fireEvent.click(screen.getByText('Open details'));

    expect(screen.queryByRole('link', { name: 'View Recording' })).toBeNull();
  });

  // #15024
  it('shows the time on VNC, and no such line for a session that never was on it', () => {
    sessionState.session = { ...sessionState.session, durationSeconds: 1200, vncSeconds: 720 };
    const { unmount } = render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));
    expect(screen.getByText('Time on VNC')).toBeTruthy();
    expect(screen.getByTestId('session-detail-vnc').textContent).toBe('12m 0s');
    unmount();
    sessionState.session = { ...sessionState.session, vncSeconds: null };
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));
    expect(screen.queryByTestId('session-detail-vnc')).toBeNull();
  });

  it('keeps the open session in the address, beside the filters of the list', async () => {
    window.history.replaceState({}, '', '/remote/sessions#type=desktop');
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));
    expect(window.location.hash).toBe(`#type=desktop&session=${sessionState.session.id}`);
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    expect(window.location.hash).toBe('#type=desktop');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the session that a link names, also when it is not on the page of the list', async () => {
    window.history.replaceState({}, '', '/remote/sessions#session=linked-1');
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [{ ...sessionState.session, id: 'linked-1', orgId: 'org-1', orgName: 'Contoso' }] }));
    render(<SessionHistoryPage />);
    const dialog = await screen.findByRole('dialog', { name: 'Session details' });
    expect(dialog.textContent).toContain('linked-1');
    expect(dialog.textContent).toContain('Contoso');
    expect(fetchWithAuthMock).toHaveBeenLastCalledWith('/remote/sessions/history?sessionId=linked-1', { skipOrgIdInjection: true });
  });

  it('says so when the linked session is not in the history, and drops it from the address', async () => {
    window.history.replaceState({}, '', '/remote/sessions#session=gone&type=desktop');
    fetchWithAuthMock.mockResolvedValueOnce(makeJsonResponse({ data: [] }));
    render(<SessionHistoryPage />);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(window.location.hash).toBe('#type=desktop');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // #5537 — the detail panel flags a teardown the device has not
  // yet acknowledged, and says nothing for a confirmed end.
  it('labels a pending teardown in the detail panel', () => {
    sessionState.session = { ...sessionState.session, terminationPhase: 'pending' };
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));

    expect(screen.getByText('Awaiting device confirmation')).toBeInTheDocument();
    sessionState.session = { ...sessionState.session, terminationPhase: 'confirmed' };
  });

  it('session detail shows Ended by the user', () => {
    sessionState.session = { ...sessionState.session, endReason: 'ended_by_user' };
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));

    expect(screen.getByText('Ended by the user')).toBeInTheDocument();
    sessionState.session = { ...sessionState.session, endReason: null };
  });

  // #11839 — the detail panel names the reason and the recorded error.
  it('session detail shows the end reason and the error message', () => {
    sessionState.session = {
      ...sessionState.session,
      endReason: 'never_connected',
      errorMessage: 'Session timed out: connection was never established',
    };
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));

    expect(screen.getByText('Never connected')).toBeInTheDocument();
    expect(screen.getByText('Session timed out: connection was never established')).toBeInTheDocument();
    sessionState.session = { ...sessionState.session, endReason: null, errorMessage: null };
  });

  it('session detail omits Ended by the user when endReason is null', () => {
    sessionState.session = { ...sessionState.session, endReason: null };
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));

    expect(screen.queryByText('Ended by the user')).toBeNull();
  });

  it('does not show the teardown-pending label for a confirmed end', () => {
    sessionState.session = { ...sessionState.session, terminationPhase: 'confirmed' };
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));

    expect(screen.queryByText('Awaiting device confirmation')).toBeNull();
  });

  it('renders safe same-origin recording URLs', () => {
    sessionState.recordingUrl = '/recording.mp4';

    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));

    expect(screen.getByRole('link', { name: 'View Recording' })).toHaveAttribute(
      'href',
      `${window.location.origin}/recording.mp4`,
    );
  });
});

// Regression guard: the CSV export was changed from genuinely-broken hand-rolled
// quoting (no quote-doubling, no formula neutralization) to the shared
// `toCsv(...)`. Prove an attacker-influenced session field (deviceHostname /
// userName are agent-reported) is BOTH formula-neutralized (leading ') and
// RFC-4180 quoted in the exported blob.
describe('SessionHistoryPage CSV export', () => {
  let capturedBlob: Blob | null;

  beforeEach(() => {
    capturedBlob = null;
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        capturedBlob = blob;
        return 'blob:mock';
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
  });

  it('neutralizes and RFC-4180-quotes formula injection from agent-supplied fields', async () => {
    // One page with total=1 so handleExport's pagination loop terminates after
    // a single fetch. normalizeRemoteSession is the identity stub, so these raw
    // fields flow straight into the CSV row builder.
    fetchWithAuthMock.mockResolvedValue(
      makeJsonResponse({
        data: [
          {
            id: 'sess-1',
            deviceId: 'dev-1',
            deviceHostname: '=cmd()|/C calc', // formula-injection payload
            deviceOsType: 'windows',
            userId: 'user-1',
            userName: 'evil "quote"', // embedded double-quote → must be doubled
            userEmail: 'evil@example.com',
            type: 'terminal',
            status: 'disconnected',
            startedAt: '2026-06-01T00:00:00.000Z',
            endedAt: '2026-06-01T00:05:00.000Z',
            durationSeconds: 300,
            bytesTransferred: 2048,
            createdAt: '2026-06-01T00:00:00.000Z',
          },
        ],
        pagination: { total: 1 },
      }),
    );

    render(<SessionHistoryPage />);

    fireEvent.click(screen.getByText('Export'));

    await waitFor(() => {
      expect(capturedBlob).not.toBeNull();
    });

    const csv = await capturedBlob!.text();

    // Formula char neutralized with a leading single quote AND the cell is quoted.
    expect(csv).toContain('"\'=cmd()|/C calc"');
    // Embedded double-quote doubled inside the quoted cell.
    expect(csv).toContain('"evil ""quote"""');
    // Header row still present.
    expect(csv.split('\n')[0]).toContain('Device');
  });
});

describe('SessionHistoryPage export says what it did', () => {
  const row = (id: string) => ({ ...sessionState.session, id });
  const page = (rows: unknown[], total: number) => makeJsonResponse({ data: rows, pagination: { total } });
  let blobs: Blob[];

  beforeEach(() => {
    blobs = [];
    fetchWithAuthMock.mockReset();
    vi.mocked(showToast).mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: (b: Blob) => { blobs.push(b); return 'blob:x'; } });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  });
  afterEach(() => vi.restoreAllMocks());

  const run = () => {
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Export'));
  };

  it('asks for the sessions the screen shows', async () => {
    fetchWithAuthMock.mockResolvedValue(page([row('a')], 1));
    run();
    await waitFor(() => expect(blobs).toHaveLength(1));
    const url = new URL(String(fetchWithAuthMock.mock.calls[0][0]), 'http://x');
    expect(Object.fromEntries(url.searchParams)).toEqual({ type: 'terminal', search: 'desk', limit: '100', page: '1' });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('adds the display name as a column of its own and leaves the others as they were', async () => {
    fetchWithAuthMock.mockResolvedValue(page([
      { ...row('a'), deviceHostname: 'host-1', deviceDisplayName: '=Front desk' },
      { ...row('b'), deviceHostname: 'host-2', deviceDisplayName: null },
    ], 2));
    run();
    await waitFor(() => expect(blobs).toHaveLength(1));
    const [head, first, second] = (await blobs[0].text()).trim().split(/\r?\n/).map((line) => line.split(','));
    expect(head!.map((cell) => cell.replaceAll('"', ''))).toEqual([
      'ID', 'Device', 'User', 'Type', 'Status', 'End Reason', 'Started', 'Ended', 'Duration (s)', 'Bytes Transferred', 'Device Display Name',
    ]);
    expect(first![1]).toContain('host-1');
    expect(first!.at(-1)).toBe('"\'=Front desk"');
    expect(second!.at(-1)!.replaceAll('"', '')).toBe('');
  });

  it('says that the export failed, and writes no file', async () => {
    fetchWithAuthMock.mockResolvedValue(makeJsonResponse({ error: 'Busy' }, false));
    run();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(blobs).toHaveLength(0);
  });

  it('says how much the file holds when a later page fails', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(page([row('a'), row('b')], 5))
      .mockRejectedValueOnce(new Error('network'));
    run();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/2.*5/) }));
    expect(blobs).toHaveLength(1);
  });

  it('says how much the file holds when the server stops early', async () => {
    fetchWithAuthMock.mockResolvedValueOnce(page([row('a')], 3)).mockResolvedValueOnce(page([], 3));
    run();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ type: 'warning', message: expect.stringMatching(/1.*3/) }));
  });

  it('writes a session once that moved to the next page meanwhile', async () => {
    fetchWithAuthMock
      .mockResolvedValueOnce(page([row('a'), row('b')], 3))
      .mockResolvedValueOnce(page([row('b'), row('c')], 3));
    run();
    await waitFor(() => expect(blobs).toHaveLength(1));
    expect((await blobs[0].text()).trim().split('\n')).toHaveLength(4);
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('SessionHistoryPage details', () => {
  it('links the device', () => {
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));
    expect(screen.getByRole('link', { name: 'host-1' })).toHaveAttribute('href', '/devices/device-1');
  });
});

describe('SessionHistoryPage preview features per partner', () => {
  // Answers /config with an empty server list and /config/preview-features with the partner's grants.
  function answerAs(partnerPreviews: Array<{ key: string; enabledAt: string }>) {
    fetchWithAuthMock.mockImplementation(async (url: string) => {
      if (url === '/config') return makeJsonResponse({ previewFeatures: [] });
      if (url === '/config/preview-features') return makeJsonResponse({ partnerPreviews });
      throw new Error(`unexpected request ${url}`);
    });
  }

  function signInAsNewPartner() {
    setPartnerPreviewsSignedIn(true);
    resetPartnerPreviewsCache();
    useFeaturesStore.setState({
      loaded: false,
      configOk: false,
      serverPreviewFeatures: [],
      partnerPreviews: [],
      partnerPreviewsSettled: false,
      previewFeatures: [],
    });
  }

  afterEach(() => {
    fetchWithAuthMock.mockReset();
    setPartnerPreviewsSignedIn(false);
  });

  it('the recording link shows for a partner granted session_recording and not for another partner', async () => {
    sessionState.recordingUrl = '/recording.mp4';

    // Partner A holds the grant.
    answerAs([{ key: 'session_recording', enabledAt: '2026-12-01T10:00:00.000Z' }]);
    signInAsNewPartner();
    const first = render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));
    expect(await screen.findByRole('link', { name: 'View Recording' })).toBeInTheDocument();
    first.unmount();

    // Partner B signs in on the same document with no grant and no server-wide preview.
    answerAs([]);
    signInAsNewPartner();
    render(<SessionHistoryPage />);
    fireEvent.click(screen.getByText('Open details'));
    await waitFor(() => {
      expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(true);
    });
    expect(screen.queryByRole('link', { name: 'View Recording' })).toBeNull();
  });
});
