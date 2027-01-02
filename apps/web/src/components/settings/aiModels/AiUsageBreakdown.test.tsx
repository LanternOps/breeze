import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { jsonRes } from './testFixtures';

const fetchWithAuth = vi.fn();
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: (...a: unknown[]) => fetchWithAuth(...a), registerOrgIdProvider: vi.fn() }));
const session = vi.hoisted(() => ({ users: true, org: true }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: (resource: string) => resource !== 'users' || session.users }) }));
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => ({ org: session.org, site: true }) }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));

import { navigateTo } from '@/lib/navigation';
import AiUsageBreakdown from './AiUsageBreakdown';

const A = 'platform:platform:claude-sonnet-x';
const ORG = '22222222-2222-4222-8222-222222222222';

const totals = { invocations: 80, costCents: 1234, inputTokens: 1, outputTokens: 2, refusals: 2, refusalRate: 0.025, fallbacks: 1, failovers: 2 };
const emptyBreakdown = (groupBy: string) => ({
  groupBy, from: '2026-10-01', to: '2026-10-17', orgId: null, rows: [],
  totals: { invocations: 0, costCents: 0, inputTokens: 0, outputTokens: 0, refusals: 0, refusalRate: 0, fallbacks: 0, failovers: 0 },
});

beforeEach(() => {
  fetchWithAuth.mockReset();
  session.users = true;
  session.org = true;
  window.location.hash = '';
});

describe('AiUsageBreakdown', () => {
  it('loads month-to-date by model and renders rows with refusal rate, footer totals and footnote', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({
      groupBy: 'model', from: '2026-10-01', to: '2026-10-17', orgId: null,
      rows: [{ key: A, label: 'Model A', invocations: 80, costCents: 1234, inputTokens: 1, outputTokens: 2, refusals: 2, refusalRate: 0.025, fallbacks: 1, failovers: 2 }],
      totals,
    }));
    render(<AiUsageBreakdown orgId={null} />);
    expect((await screen.findByTestId(`ai-usage-breakdown-refusals-${A}`)).textContent).toMatch(/2 \(2\.5%\)/);
    expect(fetchWithAuth.mock.calls[0][0]).toMatch(/^\/ai\/models\/usage\?groupBy=model/);
    expect(fetchWithAuth.mock.calls[0][0]).not.toMatch(/from=/);
    expect(screen.getByTestId(`ai-usage-breakdown-row-${A}`).textContent).toMatch(/Model A.*\$12\.34/);
    expect(screen.getByTestId('ai-usage-breakdown-totals').textContent).toMatch(/\$12\.34/);
    expect(screen.getByTestId('ai-usage-breakdown').textContent).toMatch(/Refusal rate is per model call/);
    expect((screen.getByTestId('ai-usage-range-from') as HTMLInputElement).value).toBe('2026-10-01');
    expect(screen.getByTestId('ai-usage-col-failovers')).toBeTruthy();
    expect(screen.getByTestId(`ai-usage-breakdown-failovers-${A}`).textContent).toBe('2');
  });

  const row = (key: string, over: Record<string, unknown> = {}) => ({
    key, label: key, invocations: 1, costCents: 10, inputTokens: 1, outputTokens: 1, refusals: 0, refusalRate: 0, fallbacks: 0, failovers: 0, ...over,
  });
  const shown = () => screen.getAllByTestId(/^ai-usage-breakdown-row-/).map((el) => el.getAttribute('data-testid')!.replace('ai-usage-breakdown-row-', ''));
  const answer = (groupBy: string, rows: unknown[]) => fetchWithAuth.mockResolvedValue(jsonRes({ ...emptyBreakdown(groupBy), rows, totals }));

  it('sorts by every column', async () => {
    answer('model', [
      row('b', { invocations: 2, costCents: 30, inputTokens: 1, outputTokens: 3, refusals: 2, fallbacks: 1, failovers: 3 }),
      row('a', { invocations: 1, costCents: 20, inputTokens: 3, outputTokens: 2, refusals: 1, fallbacks: 3, failovers: 2 }),
      row('c', { invocations: 3, costCents: 10, inputTokens: 2, outputTokens: 1, refusals: 3, fallbacks: 2, failovers: 1 }),
    ]);
    render(<AiUsageBreakdown orgId={null} />);
    const expected: Record<string, string[]> = {
      name: ['a', 'b', 'c'], calls: ['a', 'b', 'c'], cost: ['c', 'a', 'b'], input: ['b', 'c', 'a'],
      output: ['c', 'a', 'b'], refusals: ['a', 'b', 'c'], fallbacks: ['b', 'c', 'a'], failovers: ['c', 'a', 'b'],
    };
    await screen.findByTestId('ai-usage-sort-name');
    expect(shown()).toEqual(['b', 'a', 'c']);
    for (const [key, order] of Object.entries(expected)) {
      fireEvent.click(screen.getByTestId(key === 'failovers' ? 'ai-usage-col-failovers' : `ai-usage-sort-${key}`));
      expect(shown(), key).toEqual(order);
    }
    expect(window.location.hash).toBe('');
  });

  it('has pages under one total of everything, and another grouping starts on the first page', async () => {
    answer('model', Array.from({ length: 60 }, (_, i) => row(`m${i}`)));
    render(<AiUsageBreakdown orgId={null} />);
    fireEvent.click(await screen.findByTestId('ai-usage-pager-next'));
    expect(shown()).toHaveLength(10);
    expect(screen.getByTestId('ai-usage-breakdown-totals')).toHaveTextContent('$12.34');
    fireEvent.click(screen.getByTestId('ai-usage-groupby-surface'));
    await waitFor(() => expect(shown()).toHaveLength(50));
  });

  it('shows rows and totals only for what is asked now: another grouping, organization or range takes the former ones away', async () => {
    const answers: Array<(rows: unknown[]) => void> = [];
    fetchWithAuth.mockImplementation((url: string) => new Promise((resolve) => {
      const groupBy = new URL(url, 'http://x').searchParams.get('groupBy')!;
      answers.push((rows) => resolve(jsonRes({ ...emptyBreakdown(groupBy), rows, totals })));
    }));
    const { rerender } = render(<AiUsageBreakdown orgId={null} />);
    const gone = () => {
      expect(screen.queryByTestId('ai-usage-breakdown-table')).toBeNull();
      expect(screen.queryByTestId('ai-usage-breakdown-totals')).toBeNull();
      expect(screen.queryByTestId('ai-usage-breakdown-empty')).toBeNull();
      expect(screen.queryByTestId('ai-usage-breakdown-error')).toBeNull();
    };
    answers[0]!([row('m1')]);
    expect(await screen.findByTestId('ai-usage-breakdown-row-m1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ai-usage-groupby-surface'));
    gone();
    answers[1]!([row('chat')]);
    expect(await screen.findByTestId('ai-usage-breakdown-row-chat')).toBeInTheDocument();
    rerender(<AiUsageBreakdown orgId={ORG} />);
    gone();
    answers[2]!([row('chat')]);
    expect(await screen.findByTestId('ai-usage-breakdown-row-chat')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('ai-usage-range-from'), { target: { value: '2026-09-01' } });
    gone();
    // The range on screen is the one asked for: the end that was shown stays.
    expect(screen.getByTestId('ai-usage-range-to')).toHaveValue('2026-10-17');
    expect(fetchWithAuth.mock.calls[3]![0]).toContain('from=2026-09-01&to=2026-10-17');
  });

  it('finds a model by its name, and the totals stay those of everything', async () => {
    answer('model', [...Array.from({ length: 60 }, (_, i) => row(`m${i}`)), row('haiku-small')]);
    render(<AiUsageBreakdown orgId={null} />);
    fireEvent.click(await screen.findByTestId('ai-usage-pager-next'));
    const before = screen.getByTestId('ai-usage-breakdown-totals').textContent;
    fireEvent.change(screen.getByRole('textbox', { name: 'Search by name' }), { target: { value: 'HAIKU' } });
    expect(shown()).toEqual(['haiku-small']);
    expect(screen.getByTestId('ai-usage-breakdown-totals').textContent).toBe(before);

    fireEvent.change(screen.getByRole('textbox', { name: 'Search by name' }), { target: { value: 'nothing' } });
    expect(screen.queryAllByTestId(/^ai-usage-breakdown-row-/)).toHaveLength(0);
    expect(screen.getByTestId('ai-usage-breakdown-totals').textContent).toBe(before);
    fireEvent.click(screen.getByTestId('ai-usage-breakdown-no-match-clear-filters'));
    expect(shown()).toHaveLength(50);
  });

  it('another grouping starts without the search of the former one', async () => {
    answer('model', [row('m1'), row('m2')]);
    render(<AiUsageBreakdown orgId={null} />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Search by name' }), { target: { value: 'm1' } });
    expect(shown()).toEqual(['m1']);
    answer('surface', [row('chat'), row('helper')]);
    fireEvent.click(screen.getByTestId('ai-usage-groupby-surface'));
    await waitFor(() => expect(shown()).toEqual(['chat', 'helper']));
  });

  it('says that only the most expensive rows are listed when the server cut them, and offers no search', async () => {
    // The server sends one more than is shown.
    answer('model', Array.from({ length: 201 }, (_, i) => row(`m${i}`)));
    render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByTestId('ai-usage-breakdown-cut')).toHaveTextContent('Only the 200 most expensive rows are listed. The totals cover all of them.');
    expect(screen.queryByRole('textbox', { name: 'Search by name' })).toBeNull();
  });

  it('exactly 200 rows are all there are: no "only", and the search stays', async () => {
    answer('org', Array.from({ length: 200 }, (_, i) => row(`o${i}`)));
    render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByRole('textbox', { name: 'Search by name' })).toBeInTheDocument();
    expect(screen.queryByTestId('ai-usage-breakdown-cut')).toBeNull();
  });

  it('a failed read can be tried again', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes({}, 500));
    render(<AiUsageBreakdown orgId={null} />);
    const retry = await screen.findByTestId('ai-usage-breakdown-error-retry');
    answer('model', [row('m1')]);
    fireEvent.click(retry);
    await waitFor(() => expect(shown()).toEqual(['m1']));
  });

  it('a refused read says that access is missing and offers no Retry', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'Forbidden' }, 403));
    render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByText('Access denied')).toBeInTheDocument();
    expect(screen.queryByTestId('ai-usage-breakdown-error-retry')).toBeNull();
  });

  it('reads its grouping beside the keys of the sessions list, and keeps those when it changes', async () => {
    window.location.hash = '#usage-by-org&sessions.page=2';
    answer('org', [row('o1')]);
    render(<AiUsageBreakdown orgId={null} />);
    await screen.findByTestId('ai-usage-breakdown-row-o1');
    expect(fetchWithAuth.mock.calls.map(([url]) => url)).toEqual(['/ai/models/usage?groupBy=org']);
    fireEvent.click(screen.getByTestId('ai-usage-groupby-user'));
    expect(window.location.hash).toBe('#usage-by-user&sessions.page=2');
  });

  it('the keys of the sessions list alone leave the default grouping', async () => {
    window.location.hash = '#sessions.page=2';
    answer('model', [row('m1')]);
    render(<AiUsageBreakdown orgId={null} />);
    await screen.findByTestId('ai-usage-breakdown-row-m1');
    fireEvent.click(screen.getByTestId('ai-usage-groupby-surface'));
    expect(window.location.hash).toBe('#usage-by-surface&sessions.page=2');
  });

  it('a list that may be cut by the server is not sorted here', async () => {
    answer('org', Array.from({ length: 201 }, (_, i) => row(`o${i}`)));
    render(<AiUsageBreakdown orgId={null} />);
    await screen.findByTestId('ai-usage-breakdown-table');
    expect(screen.queryByTestId('ai-usage-sort-name')).toBeNull();
    expect(shown()).toHaveLength(200);
  });

  it('an organization opens its record, for who may open it', async () => {
    window.location.hash = '#usage-by-org';
    answer('org', [row(ORG, { label: 'Acme' })]);
    const { unmount } = render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByRole('link', { name: 'Acme' })).toHaveAttribute('href', `/organizations/${ORG}`);
    unmount();
    session.org = false;
    render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('a technician opens their user row, for who may open it; the system and a user without a name do not', async () => {
    window.location.hash = '#usage-by-user';
    answer('user', [row('u-1', { label: 'Pat' }), row('system'), row('u-gone')]);
    const { unmount } = render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByRole('link', { name: 'Pat' })).toHaveAttribute('href', '/settings/users#u-1');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    unmount();
    session.users = false;
    render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByText('Pat')).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('switches grouping, passes the org filter, and writes the hash', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(emptyBreakdown('surface')));
    render(<AiUsageBreakdown orgId={ORG} />);
    fireEvent.click(await screen.findByTestId('ai-usage-groupby-surface'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)![0]).toMatch(new RegExp(`groupBy=surface.*orgId=${ORG}`)));
    expect(window.location.hash).toBe('#usage-by-surface');
  });

  it('titles the card by the active grouping', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(emptyBreakdown('model')));
    render(<AiUsageBreakdown orgId={null} />);
    expect(await screen.findByRole('heading', { name: 'AI usage by model' })).toBeTruthy();
    fetchWithAuth.mockResolvedValue(jsonRes(emptyBreakdown('org')));
    fireEvent.click(screen.getByTestId('ai-usage-groupby-org'));
    expect(await screen.findByRole('heading', { name: 'AI usage by organization' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('ai-usage-groupby-user'));
    expect(await screen.findByRole('heading', { name: 'AI usage by technician' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('ai-usage-groupby-surface'));
    expect(await screen.findByRole('heading', { name: 'AI usage by feature' })).toBeTruthy();
  });

  it('reads the grouping from the hash on mount', async () => {
    window.location.hash = '#usage-by-org';
    fetchWithAuth.mockResolvedValue(jsonRes(emptyBreakdown('org')));
    render(<AiUsageBreakdown orgId={null} />);
    await waitFor(() => expect(fetchWithAuth.mock.calls[0][0]).toMatch(/groupBy=org/));
    expect(screen.getByTestId('ai-usage-groupby-org').getAttribute('aria-selected')).toBe('true');
  });

  it('follows hashchange', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(emptyBreakdown('model')));
    render(<AiUsageBreakdown orgId={null} />);
    await screen.findByTestId('ai-usage-breakdown-empty');
    window.location.hash = '#usage-by-user';
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)![0]).toMatch(/groupBy=user/));
  });

  it('sends a range only once both dates are chosen', async () => {
    fetchWithAuth.mockResolvedValue(jsonRes(emptyBreakdown('model')));
    render(<AiUsageBreakdown orgId={null} />);
    await screen.findByTestId('ai-usage-breakdown-empty');
    fireEvent.change(screen.getByTestId('ai-usage-range-from'), { target: { value: '2026-09-01' } });
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)![0]).toMatch(/from=2026-09-01&to=2026-10-17/));
  });

  it('labels surfaces and the system user with localized names', async () => {
    window.location.hash = '#usage-by-user';
    fetchWithAuth.mockResolvedValue(jsonRes({
      ...emptyBreakdown('user'),
      rows: [{ key: 'system', label: 'system', invocations: 1, costCents: 0, inputTokens: 0, outputTokens: 0, refusals: 0, refusalRate: 0, fallbacks: 0, failovers: 0 }],
    }));
    render(<AiUsageBreakdown orgId={null} />);
    expect((await screen.findByTestId('ai-usage-breakdown-row-system')).textContent).toMatch(/System \/ agents/);
  });

  it('marks a model row whose serving connection was disconnected, and only that row', async () => {
    const GONE = 'partner_key:dddddddd-dddd-4ddd-8ddd-dddddddddddd:claude-sonnet-x';
    const LIVE = 'partner_key:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee:claude-sonnet-x';
    const row = (key: string, connectionDisconnected: boolean) => ({
      key, label: 'Sonnet X', invocations: 1, costCents: 10, inputTokens: 1, outputTokens: 1, refusals: 0, refusalRate: 0, fallbacks: 0, failovers: 0, connectionDisconnected,
    });
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ ...emptyBreakdown('model'), rows: [row(GONE, true), row(LIVE, false)], totals }));
    render(<AiUsageBreakdown orgId={null} />);
    const marker = await screen.findByTestId(`ai-usage-breakdown-disconnected-${GONE}`);
    expect(marker.textContent).toBe('Disconnected');
    expect(marker.getAttribute('title')).toMatch(/connection that served these calls/i);
    expect(screen.getByTestId(`ai-usage-breakdown-row-${GONE}`).textContent).toMatch(/Sonnet X\s*Disconnected/);
    expect(screen.queryByTestId(`ai-usage-breakdown-disconnected-${LIVE}`)).toBeNull();
  });

  it('shows the empty state', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes(emptyBreakdown('model')));
    render(<AiUsageBreakdown orgId={null} />);
    await screen.findByTestId('ai-usage-breakdown-empty');
  });

  it('shows the error state on a failed load and logs the status', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'x' }, 500));
    render(<AiUsageBreakdown orgId={null} />);
    await screen.findByTestId('ai-usage-breakdown-error');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('AiUsageBreakdown'), expect.objectContaining({ message: '500' }));
    log.mockRestore();
  });

  it('routes a 401 to login instead of the error state', async () => {
    vi.mocked(navigateTo).mockClear();
    fetchWithAuth.mockResolvedValueOnce(jsonRes({ error: 'x' }, 401));
    render(<AiUsageBreakdown orgId={null} />);
    await waitFor(() => expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true }));
    expect(screen.queryByTestId('ai-usage-breakdown-error')).toBeNull();
  });
});

const QT = {
  invocations: 10, costCents: 100, refusals: 1, refusalRate: 0.1, refusedToolBatches: 0, refusedToolBatchRate: 0, failovers: null, failoverRate: null,
  conversations: 3, costPerConversationCents: 33, sessions: 3, flagged: 1, autoFlagged: 2, flagRate: 1 / 3,
  switchedAway: 1, continued: null, leftRate: 1 / 3, resolvedSessions: 2, medianTurnsToResolution: 4,
  agentRuns: 0, agentRunsCompleted: 0, agentCompletionRate: null,
};
const OFF = '33333333-3333-4333-8333-333333333333';
const quality = (groupBy: string, rows: unknown[] = []) => ({
  groupBy, from: '2026-10-01', to: '2026-10-17', orgId: null, rows, totals: QT, sources: { failovers: false, continuations: false },
});

describe('AiUsageBreakdown quality view (W11)', () => {
  it('switches to Quality, writes the hash and loads the quality endpoint', async () => {
    fetchWithAuth.mockResolvedValueOnce(jsonRes(emptyBreakdown('model'))).mockResolvedValue(jsonRes(quality('model')));
    render(<AiUsageBreakdown orgId={ORG} />);
    fireEvent.click(await screen.findByTestId('ai-usage-view-quality'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)![0]).toMatch(new RegExp(`^/ai/models/usage/quality\\?groupBy=model.*orgId=${ORG}`)));
    expect(window.location.hash).toBe('#quality-by-model');
    expect(screen.getByTestId('ai-quality-groupby-prompt_profile')).toBeTruthy();
    expect(screen.getByTestId('ai-quality-groupby-tool_profile').textContent).toMatch(/Tool profile/);
    expect(screen.queryByTestId('ai-usage-groupby-user')).toBeNull();
  });

  it('reads #quality-by-prompt_profile on mount and never loads the spend endpoint', async () => {
    window.location.hash = '#quality-by-prompt_profile';
    fetchWithAuth.mockResolvedValue(jsonRes(quality('prompt_profile', [{ ...QT, key: 'claude-small', label: null, connectionName: null }, { ...QT, key: 'unrecorded', label: null, connectionName: null }])));
    render(<AiUsageBreakdown orgId={null} />);
    expect((await screen.findByTestId('ai-quality-row-claude-small')).textContent).toMatch(/Small Claude/);
    expect(screen.getByTestId('ai-quality-row-unrecorded').textContent).toMatch(/Not recorded/);
    expect(fetchWithAuth.mock.calls.every(([url]) => String(url).startsWith('/ai/models/usage/quality'))).toBe(true);
  });

  it('null metrics render a dash with the not-recorded hint', async () => {
    window.location.hash = '#quality-by-model';
    fetchWithAuth.mockResolvedValue(jsonRes(quality('model', [{ ...QT, key: OFF, label: 'Sonnet 5.5', connectionName: null }])));
    render(<AiUsageBreakdown orgId={null} />);
    const cell = await screen.findByTestId(`ai-quality-failover-${OFF}`);
    expect(cell.textContent).toBe('—Not reported (Not recorded on this server yet)');
    expect(cell.querySelector('[title]')!.getAttribute('title')).toBe('Not recorded on this server yet');
    expect(screen.getByTestId(`ai-quality-flag-${OFF}`).textContent).toMatch(/33\.3%.*2 flagged automatically/);
    expect(screen.getByTestId(`ai-quality-turns-${OFF}`).textContent).toMatch(/4.*2 resolved/);
  });

  it('labels model rows with their connection, a removed model, and few-conversation rows', async () => {
    window.location.hash = '#quality-by-model';
    fetchWithAuth.mockResolvedValue(jsonRes(quality('model', [
      { ...QT, key: OFF, label: 'Sonnet 5.5', connectionName: 'Acme key' },
      { ...QT, key: 'gone', label: null, connectionName: null },
      { ...QT, key: 'unattributed', label: null, connectionName: null },
    ])));
    render(<AiUsageBreakdown orgId={null} />);
    expect((await screen.findByTestId(`ai-quality-row-${OFF}`)).textContent).toMatch(/Sonnet 5\.5 · Acme key/);
    expect(screen.getByTestId('ai-quality-row-gone').textContent).toMatch(/Removed model · Breeze platform/);
    expect(screen.getByTestId('ai-quality-row-unattributed').textContent).toMatch(/Not attributed to a model/);
    expect(screen.getByTestId(`ai-quality-few-${OFF}`)).toBeTruthy();
  });

  it('a quality_timeout 503 asks for a shorter range', async () => {
    window.location.hash = '#quality-by-surface';
    fetchWithAuth.mockResolvedValue(jsonRes({ error: 'x', code: 'quality_timeout' }, 503));
    render(<AiUsageBreakdown orgId={null} />);
    expect((await screen.findByTestId('ai-quality-timeout')).textContent).toMatch(/shorter range/);
  });

  it('switching back to Spend restores #usage-by-model and the spend endpoint', async () => {
    window.location.hash = '#quality-by-model';
    fetchWithAuth.mockResolvedValueOnce(jsonRes(quality('model'))).mockResolvedValue(jsonRes(emptyBreakdown('model')));
    render(<AiUsageBreakdown orgId={null} />);
    fireEvent.click(await screen.findByTestId('ai-usage-view-spend'));
    await waitFor(() => expect(fetchWithAuth.mock.calls.at(-1)![0]).toMatch(/^\/ai\/models\/usage\?groupBy=model/));
    expect(window.location.hash).toBe('#usage-by-model');
  });
});
