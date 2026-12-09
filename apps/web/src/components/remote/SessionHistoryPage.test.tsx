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

vi.mock('./SessionHistory', () => ({
  // Stub the child so tests can drive the page's own callbacks directly: an
  // "Open details" button (recording-URL safe-href tests) and an "Export"
  // button that fires the page's real handleExport (CSV export test).
  default: ({
    onViewDetails,
    onExport,
  }: {
    onViewDetails?: (session: RemoteSession) => void;
    onExport?: () => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() => onViewDetails?.({ ...sessionState.session, recordingUrl: sessionState.recordingUrl })}
      >
        Open details
      </button>
      <button type="button" onClick={() => onExport?.()}>
        Export
      </button>
    </div>
  ),
  // Identity so the raw API session shape flows straight into handleExport's
  // CSV row builder.
  normalizeRemoteSession: vi.fn((value: RemoteSession) => value),
}));

vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/lib/navigation', () => ({
  navigateTo: vi.fn(),
}));

// The shipped list of partner-previewable keys changes between waves; the rule under test is how the
// page treats a key the list holds.
vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['session_recording'] as const),
  };
});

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
