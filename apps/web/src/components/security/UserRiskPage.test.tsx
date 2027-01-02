import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import UserRiskPage from './UserRiskPage';
import { parseAuditHash } from '../audit/auditFilterParams';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

const showToast = vi.fn();
// The open person is in the address: each test starts without one.
beforeEach(() => window.history.replaceState(null, '', '/security/user-risk'));

const { session } = vi.hoisted(() => ({
  session: { user: {} as Record<string, unknown>, tokens: { accessToken: '' } },
}));
const signIn = (scope: string, user: Record<string, unknown> = {}) => {
  session.user = { permissions: [{ resource: '*', action: '*' }], ...user };
  session.tokens = { accessToken: `h.${btoa(JSON.stringify({ scope }))}.s` };
};
beforeEach(() => signIn('partner', { canManagePartnerWide: true }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: typeof session) => unknown) => select(session),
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

const flagsPayload = (enabled: boolean, source = 'org_settings') => ({
  mlFeatureFlags: {
    'ml.user_risk_v0.enabled': {
      flag: 'ml.user_risk_v0.enabled',
      enabled,
      defaultEnabled: true,
      source,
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
  bands?: Record<string, number>;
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
    // The bands' counts.
    if (url.includes('/user-risk/scores?limit=1&')) return Promise.resolve(response({ data: [], pagination: { total: cfg.bands?.[/minScore=(\d+)/.exec(url)![1]!] } }));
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

/** The feedback buttons wait until the person's detail is on screen. */
async function feedbackButton(name: RegExp): Promise<HTMLElement> {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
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

    const button = await feedbackButton(/false positive/i);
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
      message: 'False positive label saved for Alice Admin',
    }));
  });

  it('posts true-positive feedback through runAction and refetches scores', async () => {
    routeFetch({ save: 'ok' });

    render(<UserRiskPage />);

    const button = await feedbackButton(/true positive/i);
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
      message: 'True positive label saved for Alice Admin',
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
      if (typeof url === 'string' && url.includes('/user-risk/scores?limit=25')) {
        scoreCalls += 1;
        // The post-save refresh never resolves, so we observe the in-flight state.
        if (scoreCalls >= 2) return new Promise<Response>(() => {});
      }
      return (routed as (...a: unknown[]) => Promise<Response>)(url, ...rest);
    });

    render(<UserRiskPage />);

    fireEvent.click(await feedbackButton(/true positive/i));

    await screen.findByTestId('user-risk-refreshing');
    expect(screen.queryByTestId('user-risk-loading')).toBeNull();
    expect(screen.getAllByText('Alice Admin')).toHaveLength(2);
  });

  it('keeps the table mounted when the header Refresh button is clicked', async () => {
    routeFetch({ save: 'ok' });
    const routed = fetchWithAuthMock.getMockImplementation()!;
    let scoreCalls = 0;
    fetchWithAuthMock.mockImplementation((url: string, ...rest: unknown[]) => {
      if (typeof url === 'string' && url.includes('/user-risk/scores?limit=25')) {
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
      if (typeof url === 'string' && url.includes('/user-risk/scores?limit=25')) {
        scoreCalls += 1;
        if (scoreCalls >= 2) return Promise.resolve(response({ error: 'down' }, false, 500));
      }
      return (routed as (...a: unknown[]) => Promise<Response>)(url, ...rest);
    });

    render(<UserRiskPage />);

    fireEvent.click(await feedbackButton(/true positive/i));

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

    fireEvent.click(await feedbackButton(/false positive/i));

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

describe('UserRiskPage shows one person at a time (F1)', () => {
  const ORG = '00000000-0000-4000-8000-000000000001';
  const ALICE = '00000000-0000-4000-8000-000000000010';
  const BOB = '00000000-0000-4000-8000-000000000020';
  const people = {
    data: [
      scorePayload.data[0],
      { ...scorePayload.data[0], userId: BOB, userName: 'Bob Builder', userEmail: 'bob@example.com', score: 61, factors: { mfaRisk: 33 } },
    ],
  };
  const bobDetail = {
    data: {
      user: { id: BOB, name: 'Bob Builder', email: 'bob@example.com' },
      latestScore: { score: 61, severity: 'medium', factors: { mfaRisk: 33 }, calculatedAt: '2026-06-18T12:00:00.000Z' },
      recentEvents: [{ ...detailPayload.data.recentEvents[0], id: 'evt-b', description: 'Bob signed in from a new place' }],
    },
  };

  /** Every detail and feedback answer is held until the test settles it. */
  function hold() {
    const details: Record<string, (r: Response) => void> = {};
    const feedback: Record<string, (r: Response) => void> = {};
    fetchWithAuthMock.mockImplementation((url: string, init?: { method?: string }) => {
      if (url.includes('/config/ml-feature-flags')) return Promise.resolve(response(flagsPayload(true)));
      if (url.includes('/user-risk/scores')) return Promise.resolve(response(people));
      if (url.includes('/user-risk/evaluation')) return Promise.resolve(response(evaluationPayload));
      const id = /\/user-risk\/users\/([^/?]+)/.exec(url)![1];
      return new Promise<Response>((resolve) => { (init?.method === 'POST' ? feedback : details)[id] = resolve; });
    });
    return { details, feedback };
  }
  const buttons = () => [/true positive/i, /false positive/i].map((name) => screen.getByRole('button', { name }));
  const heading = () => screen.getByRole('heading', { level: 2, name: /Alice|Bob/ });

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToast.mockReset();
    useOrgStore.setState({ currentOrgId: 'org-1' });
  });

  it('takes the previous person off the screen at once and makes the feedback buttons wait', async () => {
    const { details } = hold();
    render(<UserRiskPage />);
    await waitFor(() => expect(details[ALICE]).toBeDefined());
    buttons().forEach((b) => expect(b).toBeDisabled());
    details[ALICE](response(detailPayload));
    expect(await screen.findByText('Multiple failed sign-in attempts')).toBeInTheDocument();
    buttons().forEach((b) => expect(b).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: /Bob Builder/ }));
    expect(heading()).toHaveTextContent('Bob Builder');
    expect(screen.queryByText('Multiple failed sign-in attempts')).toBeNull();
    expect(screen.queryByText('Unusual session activity')).toBeNull();
    expect(screen.queryByText(/critical/i)).toBeNull();
    expect(screen.getAllByText('alice@example.com')).toHaveLength(1); // her own row in the list
    buttons().forEach((b) => expect(b).toBeDisabled());

    details[BOB](response(bobDetail));
    expect(await screen.findByText('Bob signed in from a new place')).toBeInTheDocument();
    buttons().forEach((b) => expect(b).toBeEnabled());
  });

  it('never puts a late answer for an earlier person under a later one', async () => {
    const { details } = hold();
    render(<UserRiskPage />);
    await waitFor(() => expect(details[ALICE]).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Bob Builder/ }));
    await waitFor(() => expect(details[BOB]).toBeDefined());
    details[BOB](response(bobDetail));
    await screen.findByText('Bob signed in from a new place');
    details[ALICE](response(detailPayload));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heading()).toHaveTextContent('Bob Builder');
    expect(screen.queryByText('Multiple failed sign-in attempts')).toBeNull();
  });

  it.each([
    ['failed', response({ error: 'down' }, false, 500), 'user-risk-detail-error'],
    ['was denied', response({ error: 'no' }, false, 403), 'user-risk-detail-denied'],
    ['had no record in it', response({}), 'user-risk-detail-error'],
  ])('says nothing about the evidence and takes no feedback when the read %s', async (_case, answer, testId) => {
    const { details } = hold();
    render(<UserRiskPage />);
    await waitFor(() => expect(details[ALICE]).toBeDefined());
    details[ALICE](answer);
    await screen.findByTestId(testId);
    expect(screen.queryByText('No recent evidence found for this score.')).toBeNull();
    buttons().forEach((b) => expect(b).toBeDisabled());
  });

  it('says that there is no recent evidence when the read has none', async () => {
    const { details } = hold();
    render(<UserRiskPage />);
    await waitFor(() => expect(details[ALICE]).toBeDefined());
    details[ALICE](response({ data: { ...detailPayload.data, recentEvents: [] } }));
    expect(await screen.findByText('No recent evidence found for this score.')).toBeInTheDocument();
    buttons().forEach((b) => expect(b).toBeEnabled());
  });

  it('a failed detail of the previous person does not stay under the next one', async () => {
    const { details } = hold();
    render(<UserRiskPage />);
    await waitFor(() => expect(details[ALICE]).toBeDefined());
    details[ALICE](response({ error: 'down' }, false, 500));
    await screen.findByTestId('user-risk-detail-error');
    fireEvent.click(screen.getByRole('button', { name: /Bob Builder/ }));
    expect(screen.queryByTestId('user-risk-detail-error')).toBeNull();
  });

  it('a save for an earlier person names that person and does not spin on the later one', async () => {
    const { details, feedback } = hold();
    render(<UserRiskPage />);
    await waitFor(() => expect(details[ALICE]).toBeDefined());
    details[ALICE](response(detailPayload));
    await screen.findByText('Multiple failed sign-in attempts');
    fireEvent.click(buttons()[0]);
    await waitFor(() => expect(feedback[ALICE]).toBeDefined());
    buttons().forEach((b) => expect(b).toBeDisabled());

    fireEvent.click(screen.getByRole('button', { name: /Bob Builder/ }));
    await waitFor(() => expect(details[BOB]).toBeDefined());
    details[BOB](response(bobDetail));
    await screen.findByText('Bob signed in from a new place');
    buttons().forEach((b) => expect(b).toBeEnabled());

    feedback[ALICE](response({ success: true }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'success', message: 'True positive label saved for Alice Admin',
    })));
    expect(heading()).toHaveTextContent('Bob Builder');
    expect(JSON.parse(String((fetchWithAuthMock.mock.calls.find(([u]) => String(u).includes('/feedback'))![1] as RequestInit).body)))
      .toEqual({ orgId: ORG, outcome: 'true_positive', score: 88 });
  });
});

describe('UserRiskPage as a list of people', () => {
  const ORG = scorePayload.data[0]!.orgId;
  const ALICE = scorePayload.data[0]!.userId;
  const BOB = '00000000-0000-4000-8000-000000000020';
  const person = (over: Record<string, unknown>) => ({ ...scorePayload.data[0], ...over });
  const events = (n: number) => Array.from({ length: n }, (_, i) => ({ ...detailPayload.data.recentEvents[0], id: `e${i}`, description: `Event ${i}` }));
  const reads = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/user-risk/scores?limit=25'));
  let held: Record<string, (r: Response) => void> = {};

  function serve({ eventCount = 1, hold }: { eventCount?: number; hold?: string } = {}) {
    held = {};
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.includes('/config/ml-feature-flags')) return Promise.resolve(response(flagsPayload(true)));
      if (url.includes('/user-risk/evaluation')) return Promise.resolve(response(evaluationPayload));
      if (url.includes('limit=1&')) return Promise.resolve(response({ data: [], pagination: { total: ({ 85: 3, 70: 12, 50: 45 } as Record<string, number>)[/minScore=(\d+)/.exec(url)![1]!] } }));
      if (url.includes('/user-risk/scores')) {
        const search = new URL(url, 'http://x').searchParams.get('search');
        const rows = search ? [person({ userId: BOB, userName: `Found ${search}` })] : [person({}), person({ userId: BOB, userName: 'Bob Builder' })];
        const answer = response({ data: rows, pagination: { total: search ? 1 : 60, page: 1, limit: 25, totalPages: search ? 1 : 3 } });
        return search !== null && search === hold ? new Promise<Response>((resolve) => { held[search] = () => resolve(answer); }) : Promise.resolve(answer);
      }
      if (url.endsWith('/feedback')) return Promise.resolve(response({ success: true }));
      const id = /\/user-risk\/users\/([^/?]+)/.exec(url)![1];
      return Promise.resolve(response({ data: {
        ...detailPayload.data,
        user: { id, name: id === ALICE ? 'Alice Admin' : 'Bob Builder', email: 'x@example.com' },
        recentEvents: events(eventCount),
      } }));
    });
  }

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToast.mockReset();
    window.history.replaceState(null, '', '/security/user-risk');
    useOrgStore.setState({ currentOrgId: null, organizations: [{ id: ORG, name: 'Alpha Org' }] } as never);
  });

  it('says how many there are and leads to the next page', async () => {
    serve();
    render(<UserRiskPage />);
    expect(await screen.findByTestId('user-risk-pager')).toHaveTextContent('60');
    fireEvent.click(within(screen.getByTestId('user-risk-pager')).getByRole('button', { name: /next/i }));
    await waitFor(() => expect(reads().at(-1)).toContain('page=2'));
    expect(window.location.hash).toBe('#page=2');
  });

  it('each tile opens the people it counts', async () => {
    serve();
    render(<UserRiskPage />);
    await waitFor(() => expect(screen.getByTestId('user-risk-band-70')).toHaveTextContent('Score 70 to 8412'));
    expect(screen.getByTestId('user-risk-band-85')).toHaveTextContent('Score 85 to 1003');
    expect(screen.getByTestId('user-risk-band-50')).toHaveTextContent('Score 50 to 6945');
    fireEvent.click(screen.getByTestId('user-risk-band-70').closest('a')!);
    await waitFor(() => expect(reads().at(-1)).toBe('/user-risk/scores?limit=25&minScore=70&maxScore=84'));
    // The same bounds as the number was counted with.
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/user-risk/scores?limit=1&minScore=70&maxScore=84');
  });

  it('searches on the server, keeps the search in the address, and never shows an older answer over a newer one', async () => {
    serve({ hold: 'slow' });
    render(<UserRiskPage />);
    // Read once the page has mounted: the box then keeps what is typed.
    await screen.findByText('Critical 88');
    const box = screen.getByTestId('user-risk-search');
    fireEvent.change(box, { target: { value: 'slow' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(held.slow).toBeDefined());
    fireEvent.change(box, { target: { value: 'quick' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByText('Found quick')).toBeInTheDocument();
    await act(async () => held.slow!(undefined as never));
    expect(screen.getByText('Found quick')).toBeInTheDocument();
    expect(screen.queryByText('Found slow')).toBeNull();
    expect(new URLSearchParams(window.location.hash.slice(1)).get('q')).toBe('quick');
  });

  it('names the organization of each person while all are in view', async () => {
    serve();
    render(<UserRiskPage />);
    expect(await screen.findByTestId(`user-risk-org-${BOB}`)).toHaveTextContent('Alpha Org');
  });

  it.each([
    ['a partner member with every organization to the users of the organization', 'partner', true, `/organizations/${ORG}#users`],
    ['a member of the organization to the entry on the Users page', 'organization', false, `/settings/users#${ALICE}`],
    ['a partner member with some organizations nowhere, for that list is refused', 'partner', false, null],
  ])('the name leads %s', async (_who, scope, canManagePartnerWide, href) => {
    signIn(scope, { canManagePartnerWide });
    serve();
    render(<UserRiskPage />);
    const name = within(await screen.findByRole('heading', { name: 'Alice Admin' }));
    if (href) expect(name.getByRole('link')).toHaveAttribute('href', href);
    else expect(name.queryByRole('link')).toBeNull();
  });

  it('opens the person of a link, also one who is not on the page of the list', async () => {
    const OTHER = '00000000-0000-4000-8000-000000000099';
    window.history.replaceState(null, '', `/security/user-risk#user=${encodeURIComponent(`${ORG}:${OTHER}`)}`);
    serve();
    render(<UserRiskPage />);
    expect(await screen.findByRole('heading', { name: 'Bob Builder' })).toBeInTheDocument();
    expect(fetchWithAuthMock).toHaveBeenCalledWith(`/user-risk/users/${OTHER}?orgId=${ORG}`);
    // A label holds the score and the name that were read, not those of a row that is not there.
    fireEvent.click(await feedbackButton(/true positive/i));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Bob Builder') })));
    const [, init] = fetchWithAuthMock.mock.calls.find(([url]) => String(url).endsWith('/feedback'))!;
    expect(JSON.parse(String(init!.body))).toMatchObject({ orgId: ORG, score: 88 });
    fireEvent.click(screen.getByRole('button', { name: /Alice Admin/ }));
    expect(await screen.findByRole('heading', { name: 'Alice Admin' })).toBeInTheDocument();
    expect(new URLSearchParams(window.location.hash.slice(1)).get('user')).toBe(`${ORG}:${ALICE}`);
  });

  it.each([
    ['no user', ORG],
    ['an empty user', `${ORG}:`],
    ['no organization', `:${BOB}`],
    ['a user that is no id', `${ORG}:not-an-id`],
    ['a user that is a path', `${ORG}:../../devices/${BOB}`],
    ['an organization that is a path', `../x:${BOB}`],
    ['an id with more behind it', `${ORG}:${BOB}?orgId=x`],
    ['a third part', `${ORG}:${BOB}:x`],
  ])('a link with %s opens the list as if it named nobody', async (_what, user) => {
    window.history.replaceState(null, '', `/security/user-risk#user=${encodeURIComponent(user)}`);
    serve();
    render(<UserRiskPage />);
    // The first of the list, as without a person in the address.
    expect(await screen.findByRole('heading', { name: 'Alice Admin' })).toBeInTheDocument();
    await screen.findByText('Critical 88');
    expect(fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/user-risk/users/')))
      .toEqual([`/user-risk/users/${ALICE}?orgId=${ORG}`]);
  });

  it('keeps the chosen person open while the list goes to another page or band', async () => {
    serve();
    render(<UserRiskPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Bob Builder/ }));
    expect(await screen.findByRole('heading', { name: 'Bob Builder' })).toBeInTheDocument();
    fireEvent.click(await waitFor(() => screen.getByTestId('user-risk-band-70').closest('a')!));
    await waitFor(() => expect(reads().at(-1)).toContain('minScore=70'));
    expect(screen.getByRole('heading', { name: 'Bob Builder' })).toBeInTheDocument();
  });

  it('shows the first person of the list in view while none is chosen', async () => {
    serve();
    render(<UserRiskPage />);
    expect(await screen.findByRole('heading', { name: 'Alice Admin' })).toBeInTheDocument();
    await screen.findByText('Critical 88');
    const box = screen.getByTestId('user-risk-search');
    fireEvent.change(box, { target: { value: 'bob' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByRole('heading', { name: 'Bob Builder' })).toBeInTheDocument();
  });

  it('Refresh reads the open person again, and keeps the evidence when that fails', async () => {
    serve();
    render(<UserRiskPage />);
    await screen.findByText('Critical 88');
    const details = () => fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith('/user-risk/users/')).length;
    expect(details()).toBe(1);
    const served = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url, init) => String(url).startsWith('/user-risk/users/') ? Promise.resolve(response({}, false)) : served(url, init));
    fireEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(details()).toBe(2));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByText('Critical 88')).toBeInTheDocument();
  });

  it('never leaves the rows of the filter before under a filter that could not be read', async () => {
    serve();
    render(<UserRiskPage />);
    await screen.findByRole('button', { name: /Bob Builder/ });
    const served = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url, init) => String(url).includes('limit=25&minScore=70') ? Promise.resolve(response({}, false)) : served(url, init));
    fireEvent.click(await waitFor(() => screen.getByTestId('user-risk-band-70').closest('a')!));
    expect(await screen.findByRole('button', { name: /retry/i })).toBeInTheDocument();
    expect(screen.queryByText('Bob Builder')).toBeNull();
  });

  it('asks for no longer search than the server takes', async () => {
    window.history.replaceState(null, '', `/security/user-risk#q=${'x'.repeat(300)}`);
    serve();
    render(<UserRiskPage />);
    await waitFor(() => expect(new URL(reads().at(-1)!, 'http://x').searchParams.get('search')).toHaveLength(255));
  });

  it('offers no label to a person who may only read', async () => {
    signIn('partner', { permissions: [{ resource: 'users', action: 'read' }], canManagePartnerWide: true });
    serve();
    render(<UserRiskPage />);
    expect(await screen.findByText('Critical 88')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /true positive|false positive/i })).toBeNull();
  });

  it('says that the evidence is cut, and shows all of it', async () => {
    serve({ eventCount: 9 });
    render(<UserRiskPage />);
    expect(await screen.findByTestId('user-risk-events-shown')).toHaveTextContent('6 of 9 events shown.');
    expect(screen.queryByText('Event 8')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getByText('Event 8')).toBeInTheDocument();
    expect(screen.getByTestId('user-risk-events-shown')).toHaveTextContent('9 of 9 events shown.');
  });

  it('writes severities and events as words', async () => {
    serve();
    render(<UserRiskPage />);
    expect(await screen.findByText('Many failed sign-ins')).toBeInTheDocument();
    expect(screen.queryByText('auth_failure_burst')).toBeNull();
    expect(screen.getByText('Critical 88')).toBeInTheDocument();
    expect(screen.getByText('High')).toBeInTheDocument();
  });

  describe('what can be done about a person', () => {
    const ALICE = scorePayload.data[0]!;
    const posts = () => fetchWithAuthMock.mock.calls.filter(([url]) => url === '/user-risk/assign-training');
    const withTraining = (answer: Response) => {
      serve();
      const served = fetchWithAuthMock.getMockImplementation()!;
      fetchWithAuthMock.mockImplementation((url, init) => (url === '/user-risk/assign-training' ? Promise.resolve(answer) : served(url, init)));
    };
    const ask = async () => {
      const button = await screen.findByTestId('user-risk-assign-training');
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      return screen.findByTestId('user-risk-training-dialog');
    };
    beforeEach(() => showToast.mockReset());

    it('assigns the training after a question that says what it does, and says that it worked', async () => {
      withTraining(response({ success: true, deduplicated: false }, true, 201));
      render(<UserRiskPage />);
      const dialog = await ask();
      expect(dialog).toHaveTextContent('Alice Admin is to take the security training');
      expect(dialog).toHaveTextContent('sends Alice Admin no message');
      expect(posts()).toHaveLength(0);
      const read = fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith('/user-risk/users/')).length;
      fireEvent.click(screen.getByTestId('user-risk-training-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: 'Security training assigned to Alice Admin. Breeze sent no message.' })));
      expect(posts()).toHaveLength(1);
      expect(JSON.parse(String(posts()[0]![1]!.body))).toEqual({ orgId: ALICE.orgId, userId: ALICE.userId });
      await waitFor(() => expect(screen.queryByTestId('user-risk-training-dialog')).toBeNull());
      // The new evidence is read.
      await waitFor(() => expect(fetchWithAuthMock.mock.calls.filter(([url]) => String(url).startsWith('/user-risk/users/')).length).toBeGreaterThan(read));
    });

    it('says when the person already had it', async () => {
      withTraining(response({ success: true, deduplicated: true }, true, 201));
      render(<UserRiskPage />);
      await ask();
      fireEvent.click(screen.getByTestId('user-risk-training-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('was assigned this training a short time ago') })));
    });

    it('a refusal is said, and the question stays for another try', async () => {
      withTraining(response({ error: 'down' }, false, 503));
      render(<UserRiskPage />);
      await ask();
      fireEvent.click(screen.getByTestId('user-risk-training-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
      expect(screen.getByTestId('user-risk-training-dialog')).toBeInTheDocument();
    });

    it('says why a switched-off person cannot get the training, and offers it no more', async () => {
      withTraining(response({ error: 'User not found in this organization' }, false, 404));
      render(<UserRiskPage />);
      await ask();
      fireEvent.click(screen.getByTestId('user-risk-training-confirm'));
      const why = 'Alice Admin cannot be assigned the training: the account is switched off, or is not in this organization any more.';
      await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: why })));
      await waitFor(() => expect(screen.queryByTestId('user-risk-training-dialog')).toBeNull());
      expect(screen.queryByTestId('user-risk-assign-training')).toBeNull();
      expect(screen.getByTestId('user-risk-training-refused')).toHaveTextContent(why);
      // Another person is not concerned.
      fireEvent.click(screen.getByRole('button', { name: /Bob Builder/ }));
      expect(await screen.findByTestId('user-risk-assign-training')).toBeInTheDocument();
    });

    it('names the organization of a person who is not in the chosen one, on the page and in the question', async () => {
      withTraining(response({ success: true, deduplicated: false }, true, 201));
      const other = '00000000-0000-4000-8000-000000000002';
      useOrgStore.setState({ currentOrgId: ALICE.orgId, organizations: [{ id: ALICE.orgId, name: 'Alpha Org' }, { id: other, name: 'Beta Org' }] } as never);
      window.history.replaceState(null, '', `/security/user-risk#user=${other}:${ALICE.userId}`);
      render(<UserRiskPage />);
      const words = 'This person is in Beta Org, not in Alpha Org, which is chosen in the header.';
      expect(await screen.findByTestId('user-risk-other-organization')).toHaveTextContent(words);
      const dialog = await ask();
      expect(dialog).toHaveTextContent('Organization: Beta Org');
      expect(dialog).toHaveTextContent(words);
      fireEvent.click(screen.getByTestId('user-risk-training-confirm'));
      await waitFor(() => expect(posts()).toHaveLength(1));
      expect(JSON.parse(String(posts()[0]![1]!.body))).toEqual({ orgId: other, userId: ALICE.userId });
    });

    it('says that the name of the organization is not known, never a blank', async () => {
      serve();
      useOrgStore.setState({ currentOrgId: ALICE.orgId } as never);
      window.history.replaceState(null, '', `/security/user-risk#user=00000000-0000-4000-8000-000000000002:${ALICE.userId}`);
      render(<UserRiskPage />);
      expect(await ask()).toHaveTextContent('Organization: Unknown');
    });

    it('names the organization in the question also for a person of the chosen one, without the remark', async () => {
      serve();
      useOrgStore.setState({ currentOrgId: ALICE.orgId } as never);
      render(<UserRiskPage />);
      expect(await ask()).toHaveTextContent('Organization: Alpha Org');
      expect(screen.queryByTestId('user-risk-other-organization')).toBeNull();
    });

    it('stays open while it is sent, and then reads the list with the filter of now', async () => {
      serve();
      const served = fetchWithAuthMock.getMockImplementation()!;
      let answer!: (r: Response) => void;
      fetchWithAuthMock.mockImplementation((url, init) => (url === '/user-risk/assign-training' ? new Promise((resolve) => { answer = resolve; }) : served(url, init)));
      render(<UserRiskPage />);
      await ask();
      fireEvent.click(screen.getByTestId('user-risk-training-confirm'));
      await waitFor(() => expect(posts()).toHaveLength(1));
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      expect(screen.getByTestId('user-risk-training-dialog')).toBeInTheDocument();
      // Back, or a link, can still change the filter.
      act(() => {
        window.history.replaceState(null, '', '/security/user-risk#band=70');
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await waitFor(() => expect(reads().at(-1)).toContain('maxScore=84'));
      const before = reads().length;
      await act(async () => answer(response({ success: true, deduplicated: false }, true, 201)));
      await waitFor(() => expect(reads().length).toBeGreaterThan(before));
      expect(reads().slice(before).every((url) => url.includes('maxScore=84'))).toBe(true);
      expect(screen.queryByTestId('user-risk-training-dialog')).toBeNull();
    });

    it('is not held by the list being read again after the one before', async () => {
      withTraining(response({ success: true, deduplicated: false }, true, 201));
      render(<UserRiskPage />);
      await ask();
      const served = fetchWithAuthMock.getMockImplementation()!;
      fetchWithAuthMock.mockImplementation((url, init) => (String(url).startsWith('/user-risk/scores?limit=25') ? new Promise(() => {}) : served(url, init)));
      fireEvent.click(screen.getByTestId('user-risk-training-confirm'));
      await waitFor(() => expect(screen.queryByTestId('user-risk-training-dialog')).toBeNull());
      await ask();
      expect(screen.getByTestId('user-risk-training-confirm')).toHaveTextContent('Assign training');
    });

    it('leads to what the person did, in the form the audit log reads', async () => {
      serve();
      render(<UserRiskPage />);
      const link = await screen.findByRole('link', { name: 'Their actions in the audit log' });
      const [path, hash] = link.getAttribute('href')!.split('#');
      expect(path).toBe('/audit');
      expect(parseAuditHash(`#${hash}`).filters?.userId).toBe(ALICE.userId);
    });

    it.each([
      ['users:read alone offers neither', [{ resource: 'users', action: 'read' }], false, false],
      ['users:write offers the training', [{ resource: 'users', action: 'read' }, { resource: 'users', action: 'write' }], true, false],
      ['audit:read offers the audit log', [{ resource: 'users', action: 'read' }, { resource: 'audit', action: 'read' }], false, true],
    ])('%s', async (_name, permissions, training, audit) => {
      signIn('partner', { permissions, canManagePartnerWide: true });
      serve();
      render(<UserRiskPage />);
      expect(await screen.findByText('Critical 88')).toBeInTheDocument();
      expect(screen.queryByTestId('user-risk-assign-training') !== null).toBe(training);
      expect(screen.queryByRole('link', { name: 'Their actions in the audit log' }) !== null).toBe(audit);
    });
  });
});

describe('UserRiskPage has its title in every state', () => {
  const TITLE = 'Review user risk scores, the evidence behind them, and your evaluation labels.';
  const answerWith = (scores: () => Promise<Response>, flags: unknown = flagsPayload(true)) =>
    fetchWithAuthMock.mockImplementation((url: string) => {
      if (url.includes('/config/ml-feature-flags')) return Promise.resolve(response(flags));
      if (url.includes('/user-risk/scores?limit=25')) return scores();
      if (url.includes('/user-risk/evaluation')) return Promise.resolve(response(evaluationPayload));
      if (url.includes('/user-risk/users/')) return Promise.resolve(response(detailPayload));
      return Promise.resolve(response({ data: [] }));
    });
  const titled = () => {
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveTextContent('User Risk');
    expect(within(heading).getByTestId('maturity-badge-user_risk')).toBeInTheDocument();
    expect(screen.getByText(TITLE)).toBeInTheDocument();
  };
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    useOrgStore.setState({ currentOrgId: 'org-1' });
  });

  it('while it loads', async () => {
    answerWith(() => new Promise(() => {}));
    render(<UserRiskPage />);
    titled();
    expect(await screen.findByTestId('user-risk-loading')).toBeInTheDocument();
    titled();
  });

  it('when the read failed, and Retry reads again', async () => {
    let fail = true;
    answerWith(() => Promise.resolve(fail ? response({}, false) : response(scorePayload)));
    render(<UserRiskPage />);
    expect(await screen.findByTestId('user-risk-error')).toHaveTextContent('Failed to load user risk scores');
    titled();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('user-risk-page')).toBeInTheDocument();
    titled();
  });

  it('when the read failed, and Retry fills the tiles too', async () => {
    let fail = true;
    answerWith(() => Promise.resolve(response(scorePayload)));
    const works = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url, init) => {
      if (!String(url).includes('/user-risk/scores')) return works(url, init);
      if (fail) return Promise.resolve(response({}, false));
      return Promise.resolve(response(String(url).includes('limit=1&') ? { data: [], pagination: { total: 2 } } : scorePayload));
    });
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-error');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('user-risk-page');
    await waitFor(() => {
      for (const tile of screen.getAllByTestId(/^user-risk-band-/)) expect(tile).toHaveTextContent(/2$/);
    });
  });

  it('when the reader may not see it, and offers no Retry', async () => {
    answerWith(() => Promise.resolve(response({}, false, 403)));
    render(<UserRiskPage />);
    expect(await screen.findByTestId('user-risk-denied')).toBeInTheDocument();
    titled();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it.each([
    ['on the whole server', 'global_kill_switch', 'User risk is switched off on this Breeze server, for every organization. The person who runs the server can switch it on.'],
    ['in the settings', 'partner_settings', 'User risk is switched off in the settings that apply to this organization. No settings page has this switch: ask the person who runs your Breeze server to switch it on.'],
  ])('when it is switched off %s, and says who can switch it on', async (_where, source, words) => {
    answerWith(() => Promise.resolve(response(scorePayload)), flagsPayload(false, source));
    render(<UserRiskPage />);
    expect(await screen.findByTestId('user-risk-disabled')).toHaveTextContent(words);
    titled();
    expect(screen.queryByText(/v0|producer/i)).toBeNull();
  });

  it('when it is switched off on the whole server, and never says that it is one organization', async () => {
    answerWith(() => Promise.resolve(response(scorePayload)), flagsPayload(false, 'global_kill_switch'));
    render(<UserRiskPage />);
    const said = await screen.findByTestId('user-risk-disabled');
    expect(within(said).getByRole('heading')).toHaveTextContent('User risk scoring is switched off.');
    expect(said).not.toHaveTextContent('this organization');
  });
});

describe('UserRiskPage keeps the judgement', () => {
  const ALICE = scorePayload.data[0]!;
  const given = (over: Record<string, unknown> = {}) => ({
    outcome: 'true_positive', score: 86, judgedAt: '2026-06-17T09:30:00.000Z', judgedBy: 'Tess Technician', outdated: false, ...over,
  });
  /** `stored` is what the server answers now; a saved judgement replaces it. */
  const serveJudgement = (first: unknown) => {
    let stored = first;
    fetchWithAuthMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.includes('/config/ml-feature-flags')) return Promise.resolve(response(flagsPayload(true)));
      if (url.includes('/user-risk/evaluation')) return Promise.resolve(response(evaluationPayload));
      if (url.endsWith('/feedback')) {
        const body = JSON.parse(String(init!.body));
        stored = given({ outcome: body.outcome, score: body.score, judgedBy: 'Me Myself' });
        return Promise.resolve(response({ success: true }));
      }
      if (url.includes('/user-risk/scores')) return Promise.resolve(response({ data: [{ ...ALICE, judgement: stored }], pagination: { total: 1 } }));
      return Promise.resolve(response({ data: { ...detailPayload.data, judgement: stored } }));
    });
  };
  const inList = () => screen.getByTestId(`user-risk-judgement-${ALICE.userId}`);
  const inDetail = () => screen.findByTestId('user-risk-judgement');
  const offered = () => screen.queryAllByTestId(/^user-risk-judge-/).map((button) => button.textContent);

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToast.mockReset();
    useOrgStore.setState({ currentOrgId: 'org-1' });
  });

  it('says in the list and for the person what was judged, for which score, by whom and when', async () => {
    serveJudgement(given());
    render(<UserRiskPage />);
    for (const place of [await inDetail(), inList()]) {
      expect(place).toHaveTextContent('True positive');
      expect(place).toHaveTextContent('for score 86');
      expect(place).toHaveTextContent('by Tess Technician');
      expect(place).toHaveTextContent(/Jun 17, 2026/);
      expect(place).not.toHaveTextContent(/older/i);
    }
  });

  it('offers only to change a judgement that still holds, and shows the new one', async () => {
    serveJudgement(given());
    render(<UserRiskPage />);
    await inDetail();
    expect(offered()).toEqual(['Change to: False positive']);
    fireEvent.click(screen.getByTestId('user-risk-judge-false_positive'));
    await waitFor(() => expect(screen.getByTestId('user-risk-judgement')).toHaveTextContent('by Me Myself'));
    expect(screen.getByTestId('user-risk-judgement')).toHaveTextContent('False positive');
    expect(inList()).toHaveTextContent('False positive');
    expect(offered()).toEqual(['Change to: True positive']);
  });

  it('keeps the keyboard at the judgement when its button goes', async () => {
    serveJudgement(given());
    render(<UserRiskPage />);
    await inDetail();
    const button = screen.getByTestId('user-risk-judge-false_positive');
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByTestId('user-risk-judgement')).toHaveTextContent('by Me Myself'));
    await waitFor(() => expect(screen.getByTestId('user-risk-judgement')).toHaveFocus());
  });

  it.each([
    ['is still out', () => new Promise<Response>(() => {})],
    ['failed', () => Promise.resolve(response({}, false))],
  ])('shows the saved judgement, never the one before, while the next read %s', async (_how, next) => {
    signIn('partner', { name: 'Me Myself', canManagePartnerWide: true });
    serveJudgement(given());
    render(<UserRiskPage />);
    await inDetail();
    const served = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((url, init) => (String(url).endsWith('/feedback') ? served(url, init) : next()));
    fireEvent.click(screen.getByTestId('user-risk-judge-false_positive'));
    await waitFor(() => expect(screen.getByTestId('user-risk-judgement')).toHaveTextContent('False positive · for score 88 · by Me Myself'));
    expect(inList()).toHaveTextContent('False positive · for score 88 · by Me Myself');
    expect(offered()).toEqual(['Change to: True positive']);
  });

  it('leaves the keyboard where the person went meanwhile', async () => {
    serveJudgement(given());
    render(<UserRiskPage />);
    await inDetail();
    fireEvent.click(screen.getByTestId('user-risk-judge-false_positive'));
    const box = screen.getByTestId('user-risk-search');
    box.focus();
    await waitFor(() => expect(screen.getByTestId('user-risk-judgement')).toHaveTextContent('by Me Myself'));
    expect(box).toHaveFocus();
  });

  it('marks it as older once the risk has another level, and asks again', async () => {
    serveJudgement(given({ score: 60, outdated: true }));
    render(<UserRiskPage />);
    expect(await inDetail()).toHaveTextContent('Older judgement');
    expect(screen.getByTestId('user-risk-judgement')).toHaveTextContent('The risk level has changed since. Judge the current score.');
    expect(inList()).toHaveTextContent('Older judgement');
    expect(offered()).toEqual(['True positive', 'False positive']);
  });

  it('says when the name or the score is not known, never a blank', async () => {
    serveJudgement(given({ judgedBy: null, score: null }));
    render(<UserRiskPage />);
    expect(await inDetail()).toHaveTextContent('score not recorded');
    expect(inList()).toHaveTextContent('by a person whose name cannot be shown here');
    // For which score it was is not known, so both are offered.
    expect(offered()).toEqual(['True positive', 'False positive']);
  });

  it('shows the judgement to a person who may only read, without a button', async () => {
    signIn('partner', { permissions: [{ resource: 'users', action: 'read' }] });
    serveJudgement(given({ outdated: true }));
    render(<UserRiskPage />);
    expect(await inDetail()).toHaveTextContent('True positive');
    expect(screen.getByTestId('user-risk-judgement')).not.toHaveTextContent('Judge the current score');
    expect(offered()).toEqual([]);
  });

  it.each([['nobody judged', null], ['an older server sends no field', undefined]])('looks as before when %s', async (_why, judgement) => {
    serveJudgement(judgement);
    render(<UserRiskPage />);
    await feedbackButton(/^true positive$/i);
    expect(offered()).toEqual(['True positive', 'False positive']);
    expect(screen.queryByTestId('user-risk-judgement')).toBeNull();
    expect(screen.queryByTestId(`user-risk-judgement-${ALICE.userId}`)).toBeNull();
  });
});

describe('UserRiskPage starts where the organization sees a risk', () => {
  const thresholds = (medium: number, high: number, critical: number) => ({ medium, high, critical, spikeDelta: 15, autoAssignTrainingAtOrAbove: 80 });
  const lists = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/user-risk/scores?limit=25'));
  const counts = () => fetchWithAuthMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith('/user-risk/scores?limit=1&'));
  const policyReads = () => fetchWithAuthMock.mock.calls.filter(([url]) => url === '/user-risk/policy').length;
  const menu = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Score' });
  const options = () => [...menu().options].map((o) => o.textContent);
  let policy: () => Promise<Response>;
  const answer = (t: ReturnType<typeof thresholds>) => Promise.resolve(response({ data: { orgId: 'org-1', thresholds: t } }));

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    showToast.mockReset();
    routeFetch({ bands: { 90: 1, 60: 2, 30: 7 } });
    const routed = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((...args: Parameters<typeof fetchWithAuth>) =>
      args[0] === '/user-risk/policy' ? policy() : routed(...args));
    useOrgStore.setState({ currentOrgId: 'org-1' });
  });

  it('the list, the menu, the tiles and the sentence use the thresholds of the organization', async () => {
    policy = () => answer(thresholds(30, 60, 90));
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    expect(lists()).toEqual(['/user-risk/scores?limit=25&minScore=30']);
    expect(options()).toEqual(['Score 30 to 100', 'Score 90 to 100', 'Score 60 to 89', 'Score 30 to 59', 'Score 0 to 100']);
    expect(screen.getByTestId('user-risk-start')).toHaveTextContent('This organization counts a score of 30 or more as a risk.');
    await waitFor(() => expect(screen.getByTestId('user-risk-band-30')).toHaveTextContent('Score 30 to 597'));
    expect([...counts()].sort()).toEqual([
      '/user-risk/scores?limit=1&minScore=30&maxScore=59',
      '/user-risk/scores?limit=1&minScore=60&maxScore=89',
      '/user-risk/scores?limit=1&minScore=90',
    ]);
  });

  it('Retry after a failed list asks for the thresholds again too', async () => {
    let fail = true;
    policy = () => (fail ? Promise.resolve(response({}, false)) : answer(thresholds(30, 60, 90)));
    const routed = fetchWithAuthMock.getMockImplementation()!;
    fetchWithAuthMock.mockImplementation((...args: Parameters<typeof fetchWithAuth>) =>
      fail && String(args[0]).includes('/user-risk/scores') ? Promise.resolve(response({}, false)) : routed(...args));
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-error');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('user-risk-page');
    await waitFor(() => expect(lists().at(-1)).toBe('/user-risk/scores?limit=25&minScore=30'));
    await waitFor(() => expect(screen.getByTestId('user-risk-band-30')).toHaveTextContent('Score 30 to 597'));
  });

  it('a person can still choose lower, and comes back with Clear', async () => {
    policy = () => answer(thresholds(70, 80, 90));
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    fireEvent.change(menu(), { target: { value: 'all' } });
    await waitFor(() => expect(lists().at(-1)).toBe('/user-risk/scores?limit=25&minScore=0'));
    expect(window.location.hash).toBe('#band=all');
    expect(menu()).toHaveDisplayValue('Score 0 to 100');
  });

  it('levels that begin at the same score are one band, and nothing lower is offered than 0', async () => {
    policy = () => answer(thresholds(0, 80, 80));
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    expect(options()).toEqual(['Score 0 to 100', 'Score 80 to 100', 'Score 0 to 79']);
    expect(lists()).toEqual(['/user-risk/scores?limit=25&minScore=0']);
  });

  it('a band of the address that this organization does not have is the whole list', async () => {
    window.history.replaceState(null, '', '/security/user-risk#band=70');
    policy = () => answer(thresholds(30, 60, 90));
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    expect(lists()).toEqual(['/user-risk/scores?limit=25&minScore=30']);
    expect(menu()).toHaveDisplayValue('Score 30 to 100');
  });

  it.each([
    ['a server fault', () => Promise.resolve(response({ error: 'down' }, false, 500))],
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an answer without thresholds', () => Promise.resolve(response({ data: {} }))],
  ])('%s: the standard threshold, and the page says so; Refresh reads it again', async (_name, failure) => {
    policy = failure;
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    expect(lists()).toEqual(['/user-risk/scores?limit=25&minScore=50']);
    expect(screen.getByTestId('user-risk-start')).toHaveTextContent('risk threshold could not be read. The standard one, 50, is used instead.');
    policy = () => answer(thresholds(30, 60, 90));
    fireEvent.click(screen.getByRole('button', { name: /^refresh$/i }));
    await waitFor(() => expect(screen.getByTestId('user-risk-start')).toHaveTextContent('a score of 30 or more'));
    await waitFor(() => expect(lists().at(-1)).toBe('/user-risk/scores?limit=25&minScore=30'));
  });

  it('a Refresh that cannot read the threshold keeps the one that was read', async () => {
    policy = () => answer(thresholds(30, 60, 90));
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    policy = () => Promise.resolve(response({ error: 'down' }, false, 500));
    fireEvent.click(screen.getByRole('button', { name: /^refresh$/i }));
    await waitFor(() => expect(policyReads()).toBe(2));
    await waitFor(() => expect(lists()).toHaveLength(2));
    expect(screen.getByTestId('user-risk-start')).toHaveTextContent('a score of 30 or more');
  });

  it('all organizations: the standard threshold, without asking for one', async () => {
    useOrgStore.setState({ currentOrgId: null });
    policy = () => answer(thresholds(30, 60, 90));
    render(<UserRiskPage />);
    await screen.findByTestId('user-risk-page');
    expect(policyReads()).toBe(0);
    expect(lists()).toEqual(['/user-risk/scores?limit=25&minScore=50']);
    expect(screen.getByTestId('user-risk-start')).toHaveTextContent('All organizations are shown. A score of 50 or more counts as a risk here');
  });

  it('a late answer for the organization before is not used for the next one', async () => {
    let late!: (r: Response) => void;
    policy = () => new Promise((resolve) => { late = resolve; });
    render(<UserRiskPage />);
    await waitFor(() => expect(policyReads()).toBe(1));
    expect(lists()).toEqual([]);
    policy = () => answer(thresholds(40, 60, 90));
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    await screen.findByTestId('user-risk-page');
    await act(async () => late(response({ data: { thresholds: thresholds(10, 60, 90) } })));
    expect(screen.getByTestId('user-risk-start')).toHaveTextContent('a score of 40 or more');
    expect(lists().every((url) => url.endsWith('minScore=40'))).toBe(true);
  });
});
