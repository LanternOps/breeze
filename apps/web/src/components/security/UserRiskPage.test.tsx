import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UserRiskPage from './UserRiskPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const showToast = vi.fn();

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
}));

vi.mock('../shared/Toast', () => ({
  showToast: (input: unknown) => showToast(input),
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const response = (payload: unknown, ok = true, status = ok ? 200 : 500): Response => ({
  ok,
  status,
  statusText: ok ? 'OK' : 'ERROR',
  json: vi.fn().mockResolvedValue(payload),
}) as unknown as Response;

const flagsPayload = (enabled: boolean) => ({
  mlFeatureFlags: {
    'ml.user_risk_v0.enabled': {
      flag: 'ml.user_risk_v0.enabled',
      enabled,
      defaultEnabled: true,
      source: 'org_settings',
    },
  },
});

const scorePayload = {
  data: [
    {
      orgId: '00000000-0000-4000-8000-000000000001',
      userId: '00000000-0000-4000-8000-000000000010',
      userName: 'Alice Admin',
      userEmail: 'alice@example.com',
      score: 88,
      trendDirection: 'up',
      calculatedAt: '2026-06-18T12:00:00.000Z',
      factors: { authFailureRisk: 90, mfaRisk: 10 },
    },
  ],
};

const evaluationPayload = {
  data: {
    windowDays: 30,
    totalLabels: 4,
    truePositives: 3,
    falsePositives: 1,
    precision: 0.75,
    trainingAssigned: 2,
    trainingCompleted: 1,
    trainingCompletionRate: 0.5,
    riskSignals: 7,
    usersWithRiskSignals: 3,
    repeatSignalUsers: 2,
    repeatSignalRate: 0.667,
  },
};

const detailPayload = {
  data: {
    user: {
      id: '00000000-0000-4000-8000-000000000010',
      name: 'Alice Admin',
      email: 'alice@example.com',
    },
    latestScore: {
      score: 88,
      severity: 'critical',
      factors: { authFailureRisk: 90, sessionAnomalyRisk: 55 },
      calculatedAt: '2026-06-18T12:00:00.000Z',
    },
    recentEvents: [
      {
        id: 'evt-1',
        eventType: 'auth_failure_burst',
        severity: 'high',
        scoreImpact: 12,
        description: 'Multiple failed sign-in attempts',
        occurredAt: '2026-06-18T11:00:00.000Z',
      },
    ],
  },
};

// Route mock responses by URL + method so a test's assertions never depend on
// the exact COUNT or ORDER of fetch calls. The page fires the detail load from a
// useEffect (on user-select) while the feedback save fires from a click — their
// invocation order races under CI load, so the old positional
// `mockResolvedValueOnce` chains could feed the save POST a queued *load* payload
// (a success Response) when the test expected the save to fail. That was the
// intermittent "Test Web → UserRiskPage" red. Endpoint routing is order-
// independent. `scores`/`detail` accept a small queue for the retry tests
// (fail-then-ok); anything past the queue falls back to the default OK payload.
function routeFetch(cfg: {
  flags?: boolean;
  scores?: Array<'ok' | 'fail' | 'empty'>;
  detail?: Array<'ok' | 'fail'>;
  save?: 'ok' | 'fail';
} = {}) {
  const flags = cfg.flags ?? true;
  const scoresQ = [...(cfg.scores ?? [])];
  const detailQ = [...(cfg.detail ?? [])];
  const nextOr = (q: string[], dflt: string) => (q.length ? (q.shift() as string) : dflt);
  fetchWithAuthMock.mockImplementation((url: string, init?: { method?: string }) => {
    const method = init?.method ?? 'GET';
    if (url.includes('/config/ml-feature-flags')) return Promise.resolve(response(flagsPayload(flags)));
    if (url.includes('/feedback') && method === 'POST') {
      const okSave = cfg.save !== 'fail';
      return Promise.resolve(response(okSave ? { success: true } : { error: 'boom' }, okSave));
    }
    if (url.includes('/user-risk/scores')) {
      const s = nextOr(scoresQ, 'ok');
      if (s === 'fail') return Promise.resolve(response({ error: 'down' }, false, 500));
      if (s === 'empty') return Promise.resolve(response({ data: [] }));
      return Promise.resolve(response(scorePayload));
    }
    if (url.includes('/user-risk/evaluation')) return Promise.resolve(response(evaluationPayload));
    if (/\/user-risk\/users\/[^/?]+\?orgId=/.test(url)) {
      const d = nextOr(detailQ, 'ok');
      if (d === 'fail') return Promise.resolve(response({ error: 'detail down' }, false, 500));
      return Promise.resolve(response(detailPayload));
    }
    return Promise.resolve(response({ error: 'unrouted' }, false, 404));
  });
}

describe('UserRiskPage', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToast.mockReset();
    // useMlFeatureFlags only fetches /config/ml-feature-flags when an org is active.
    useOrgStore.setState({ currentOrgId: 'org-1' });
  });

  it('renders scores, evaluation metrics, and selected user evidence', async () => {
    routeFetch();

    render(<UserRiskPage />);

    await screen.findByTestId('user-risk-page');
    expect(screen.getAllByText('Alice Admin')).toHaveLength(2);
    expect(screen.getByText('75%')).toBeTruthy();
    expect(await screen.findByText('Multiple failed sign-in attempts')).toBeTruthy();
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/user-risk/scores?limit=25&minScore=50');
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/user-risk/evaluation?days=30');
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/user-risk/users/00000000-0000-4000-8000-000000000010?orgId=00000000-0000-4000-8000-000000000001');
  });

  it('labels the heading with the user_risk Beta badge', async () => {
    routeFetch();
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    const heading = screen.getByRole('heading', { level: 1 });
    expect(within(heading).getByTestId('maturity-badge-user_risk')).toBeTruthy();
  });

  it('labels the heading with the user_risk Beta badge when scoring is disabled', async () => {
    routeFetch({ flags: false });
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-disabled');
    const heading = screen.getByRole('heading', { level: 1 });
    expect(within(heading).getByTestId('maturity-badge-user_risk')).toBeTruthy();
  });

  it('posts false-positive feedback through runAction', async () => {
    routeFetch({ save: 'ok' });

    render(<UserRiskPage />);

    const button = await screen.findByRole('button', { name: /false positive/i });
    fireEvent.click(button);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/user-risk/users/00000000-0000-4000-8000-000000000010/feedback',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            orgId: '00000000-0000-4000-8000-000000000001',
            outcome: 'false_positive',
            score: 88,
          }),
        }),
      );
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: 'False positive label saved',
    }));
  });

  it('posts true-positive feedback through runAction and refetches scores', async () => {
    routeFetch({ save: 'ok' });

    render(<UserRiskPage />);

    const button = await screen.findByRole('button', { name: /true positive/i });
    fireEvent.click(button);

    await waitFor(() => {
      expect(fetchWithAuthMock).toHaveBeenCalledWith(
        '/user-risk/users/00000000-0000-4000-8000-000000000010/feedback',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            orgId: '00000000-0000-4000-8000-000000000001',
            outcome: 'true_positive',
            score: 88,
          }),
        }),
      );
    });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success',
      message: 'True positive label saved',
    }));
    // loadScores runs again after a successful label.
    const scoreCalls = fetchWithAuthMock.mock.calls.filter(([url]) => url === '/user-risk/scores?limit=25&minScore=50');
    expect(scoreCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the list and detail mounted while scores refresh after a label save (#9684)', async () => {
    routeFetch({ save: 'ok' });
    const routed = fetchWithAuthMock.getMockImplementation()!;
    let scoreCalls = 0;
    fetchWithAuthMock.mockImplementation((url: string, ...rest: unknown[]) => {
      if (typeof url === 'string' && url.includes('/user-risk/scores')) {
        scoreCalls += 1;
        // The post-save refresh never resolves, so we observe the in-flight state.
        if (scoreCalls >= 2) return new Promise<Response>(() => {});
      }
      return (routed as (...a: unknown[]) => Promise<Response>)(url, ...rest);
    });

    render(<UserRiskPage />);

    fireEvent.click(await screen.findByRole('button', { name: /true positive/i }));

    await screen.findByTestId('user-risk-refreshing');
    expect(screen.queryByTestId('user-risk-loading')).toBeNull();
    expect(screen.getAllByText('Alice Admin')).toHaveLength(2);
  });

  it('keeps the table mounted when the header Refresh button is clicked', async () => {
    routeFetch({ save: 'ok' });
    const routed = fetchWithAuthMock.getMockImplementation()!;
    let scoreCalls = 0;
    fetchWithAuthMock.mockImplementation((url: string, ...rest: unknown[]) => {
      if (typeof url === 'string' && url.includes('/user-risk/scores')) {
        scoreCalls += 1;
        if (scoreCalls >= 2) return new Promise<Response>(() => {});
      }
      return (routed as (...a: unknown[]) => Promise<Response>)(url, ...rest);
    });

    render(<UserRiskPage />);
    await screen.findAllByText('Alice Admin');

    fireEvent.click(screen.getByRole('button', { name: /^refresh$/i }));

    await screen.findByTestId('user-risk-refreshing');
    expect(screen.queryByTestId('user-risk-loading')).toBeNull();
    expect(screen.getAllByText('Alice Admin')).toHaveLength(2);
  });

  it('keeps the list on screen and toasts when the post-save refresh fails (#9684)', async () => {
    routeFetch({ save: 'ok' });
    const routed = fetchWithAuthMock.getMockImplementation()!;
    let scoreCalls = 0;
    fetchWithAuthMock.mockImplementation((url: string, ...rest: unknown[]) => {
      if (typeof url === 'string' && url.includes('/user-risk/scores')) {
        scoreCalls += 1;
        if (scoreCalls >= 2) return Promise.resolve(response({ error: 'down' }, false, 500));
      }
      return (routed as (...a: unknown[]) => Promise<Response>)(url, ...rest);
    });

    render(<UserRiskPage />);

    fireEvent.click(await screen.findByRole('button', { name: /true positive/i }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
    expect(screen.getByTestId('user-risk-page')).toBeTruthy();
    expect(screen.getAllByText('Alice Admin')).toHaveLength(2);
  });

  it('names each risk driver with a label and description, never the raw key (#9684)', async () => {
    routeFetch();

    render(<UserRiskPage />);

    expect(await screen.findByText('Failed sign-in attempts')).toBeTruthy();
    expect(screen.getByText(/repeated failed logins/i)).toBeTruthy();
    expect(await screen.findByText('Unusual session activity')).toBeTruthy();
    expect(screen.queryByText(/auth failure risk/i)).toBeNull();
    expect(screen.queryByText(/rules-v0/i)).toBeNull();
  });

  it('toasts an error when saving a label fails (non-2xx)', async () => {
    // The save POST returns 500 regardless of how the load/detail calls interleave.
    routeFetch({ save: 'fail' });

    render(<UserRiskPage />);

    fireEvent.click(await screen.findByRole('button', { name: /false positive/i }));

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    });
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('shows a detail-panel error inline without blanking the page, and retries just the detail load', async () => {
    routeFetch({ detail: ['fail'] }); // first detail load fails, retry succeeds

    render(<UserRiskPage />);

    // The page itself still renders (list + metrics), only the detail panel errors.
    await screen.findByTestId('user-risk-page');
    expect(await screen.findByTestId('user-risk-detail-error')).toBeTruthy();
    expect(screen.getByText('Failed to load user risk detail')).toBeTruthy();
    // The list is still present — the page was NOT replaced by the page-level error.
    expect(screen.getAllByText('Alice Admin').length).toBeGreaterThanOrEqual(1);

    const detailError = screen.getByTestId('user-risk-detail-error');
    fireEvent.click(within(detailError).getByRole('button', { name: /retry/i }));

    expect(await screen.findByText('Multiple failed sign-in attempts')).toBeTruthy();
    expect(screen.queryByTestId('user-risk-detail-error')).toBeNull();
    // The detail retry did NOT refetch the scores list.
    const scoreCalls = fetchWithAuthMock.mock.calls.filter(([url]) => url === '/user-risk/scores?limit=25&minScore=50');
    expect(scoreCalls.length).toBe(1);
  });

  it('renders the page-level error with Retry when the scores list fails to load', async () => {
    routeFetch({ scores: ['fail'] }); // first scores load fails, retry succeeds

    render(<UserRiskPage />);

    expect(await screen.findByText('Failed to load user risk scores')).toBeTruthy();
    expect(screen.queryByTestId('user-risk-page')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    await screen.findByTestId('user-risk-page');
  });

  it('renders the empty list state when no users are above threshold', async () => {
    routeFetch({ scores: ['empty'] });

    render(<UserRiskPage />);

    expect(await screen.findByText('No users are above the current risk threshold.')).toBeTruthy();
    expect(screen.getByText('Select a user to inspect risk evidence.')).toBeTruthy();
  });

  it('shows disabled state and does not fetch stale scores when user-risk v0 is disabled', async () => {
    routeFetch({ flags: false });

    render(<UserRiskPage />);

    await screen.findByTestId('user-risk-disabled');
    expect(screen.getByText('User risk scoring is disabled for this organization.')).toBeTruthy();
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/config/ml-feature-flags');
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/user-risk/scores?limit=25&minScore=50');
    expect(fetchWithAuthMock).not.toHaveBeenCalledWith('/user-risk/evaluation?days=30');
  });
});
