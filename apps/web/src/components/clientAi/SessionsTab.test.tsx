import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SessionsTab from './SessionsTab';
import { tableRow } from '@/__tests__/listRowKit';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';

vi.mock('../../stores/auth', async (original) => ({ ...(await original<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));

const inHeader = (currentOrgId: string | null, organizations: { id: string; name: string }[] = []) =>
  useOrgStore.setState({ currentOrgId, organizations: organizations as never });

const showToast = vi.fn();
vi.mock('../shared/Toast', () => ({ showToast: (a: unknown) => showToast(a) }));

const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));

const fetchMock = vi.mocked(fetchWithAuth);

const ORG_ID = '0c0c0c0c-1111-4222-8333-444455556666';
const SESSION_ID = '5e5e5e5e-1111-4222-8333-444455556666';

const LIST_ROW = {
  id: SESSION_ID,
  orgId: ORG_ID,
  orgName: 'Contoso Accounting',
  clientUserId: 'beefbeef-1111-4222-8333-444455556666',
  userEmail: 'finance.user@contoso.com',
  title: 'Q3 budget review',
  startedAt: '2026-06-10T09:00:00Z',
  lastActivityAt: '2026-06-10T09:20:00Z',
  turnCount: 6,
  totalCostCents: 12.5,
  flaggedAt: null,
  flagReason: null,
  status: 'closed',
};

const DETAIL = {
  session: {
    ...LIST_ROW,
    model: 'claude-sonnet-4-5-20250929',
    totalInputTokens: 4000,
    totalOutputTokens: 900,
    flaggedBy: null,
    createdAt: '2026-06-10T09:00:00Z',
  },
  messages: [
    {
      id: 'm1',
      role: 'user',
      content: 'Card [REDACTED:creditCard] please summarize',
      contentBlocks: null,
      toolName: null,
      toolInput: null,
      toolOutput: null,
      createdAt: '2026-06-10T09:00:01Z',
      redactionCounts: { creditCard: 1 },
    },
  ],
  toolExecutions: [
    {
      id: 't1',
      toolName: 'write_range',
      toolInput: { range: 'B2:B4' },
      status: 'completed',
      approvedBy: null,
      approvedAt: '2026-06-10T09:05:00Z',
      errorMessage: null,
      durationMs: 240,
      createdAt: '2026-06-10T09:04:00Z',
      completedAt: '2026-06-10T09:05:01Z',
    },
  ],
};

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

function mockApi(listRow: Record<string, unknown> = LIST_ROW, detail: unknown = DETAIL) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/client-ai/admin/orgs' && !init?.method) {
      return makeJsonResponse({
        data: [{ orgId: ORG_ID, orgName: 'Contoso Accounting' }],
      });
    }
    if (url.startsWith('/client-ai/admin/sessions?') && !init?.method) {
      return makeJsonResponse({
        data: [listRow],
        pagination: { total: 1, limit: 50, offset: 0 },
      });
    }
    if (url === `/client-ai/admin/sessions/${SESSION_ID}` && !init?.method) {
      return makeJsonResponse(detail);
    }
    if (url === `/client-ai/admin/sessions/${SESSION_ID}/flag` && init?.method === 'POST') {
      return makeJsonResponse({ success: true });
    }
    if (url === `/client-ai/admin/sessions/${SESSION_ID}/flag` && init?.method === 'DELETE') {
      return makeJsonResponse({ success: true });
    }
    return makeJsonResponse({ error: 'unexpected' }, false, 500);
  });
}

const signIn = (...grants: string[]) => useAuthStore.setState({
  user: { permissions: grants.map((grant) => ({ resource: grant.split(':')[0], action: grant.split(':')[1] })) } as never,
  tokens: { accessToken: 'token' } as never,
  preferencesUnread: false,
});
/** The session's row in the table, by its title. */
const row = (title = 'Q3 budget review') => tableRow(title);
const openRow = async (title = 'Q3 budget review') => fireEvent.click(within(await row(title)).getByRole('link', { name: title }));

describe('SessionsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    inHeader(null);
    signIn('*:*');
    window.history.replaceState(null, '', '/ai-for-office#sessions');
  });

  it('lists sessions and shows the transcript with redaction badges + tool trail', async () => {
    mockApi();
    render(<SessionsTab />);
    await row();
    expect(within(await row()).getByText('finance.user@contoso.com')).toBeInTheDocument();

    await openRow();
    await waitFor(() =>
      expect(screen.getByTestId('ai-office-redaction-creditCard')).toBeInTheDocument()
    );
    expect(screen.getByTestId('ai-office-redaction-creditCard').textContent).toContain('×1');
    expect(screen.getByTestId('ai-office-tool-exec-t1')).toBeInTheDocument();
    expect(screen.getByText('B2:B4')).toBeInTheDocument();
  });

  it('shows a platform-refused tool call as stopped, never as applied (#10411)', async () => {
    mockApi();
    const refusedExec = {
      ...DETAIL.toolExecutions[0],
      id: 't-refused',
      status: 'refused',
      approvedAt: null,
      errorMessage: 'Rate limit exceeded for write_range',
    };
    fetchMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === `/client-ai/admin/sessions/${SESSION_ID}`) {
        return makeJsonResponse({ ...DETAIL, toolExecutions: [refusedExec] });
      }
      if (url.startsWith('/client-ai/admin/sessions?')) {
        return makeJsonResponse({ data: [LIST_ROW], pagination: { total: 1, limit: 50, offset: 0 } });
      }
      return makeJsonResponse({ data: [{ orgId: ORG_ID, orgName: 'Contoso Accounting' }] });
    });
    render(<SessionsTab />);
    await row();
    await openRow();
    await waitFor(() => expect(screen.getByTestId('ai-office-tool-exec-t-refused')).toBeInTheDocument());

    const card = screen.getByTestId('ai-office-tool-exec-t-refused');
    expect(card.textContent).toMatch(/stopped/i);
    expect(card.textContent).not.toMatch(/refused/i);
    expect(card.textContent).not.toMatch(/applied/i);
  });

  it('flags a session with a reason (exact POST payload)', async () => {
    mockApi();
    render(<SessionsTab />);
    await row();

    await openRow();
    await waitFor(() => expect(screen.getByTestId('ai-office-session-flag')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ai-office-session-flag'));
    fireEvent.change(screen.getByTestId('ai-office-flag-reason'), {
      target: { value: 'PII concern' },
    });
    fireEvent.click(screen.getByTestId('ai-office-flag-confirm'));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true)
    );
    const postCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(String(postCall![0])).toBe(`/client-ai/admin/sessions/${SESSION_ID}/flag`);
    expect(JSON.parse(String(postCall![1]!.body))).toEqual({ reason: 'PII concern' });
  });

  it('unflags a flagged session through the confirm dialog', async () => {
    // Same mock surface as mockApi(), but the session is flagged so the
    // Unflag button renders.
    const flaggedDetail = {
      ...DETAIL,
      session: { ...DETAIL.session, flaggedAt: '2026-06-11T00:00:00Z', flagReason: 'old' },
    };
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === '/client-ai/admin/orgs' && !init?.method)
        return makeJsonResponse({ data: [{ orgId: ORG_ID, orgName: 'Contoso Accounting' }] });
      if (url.startsWith('/client-ai/admin/sessions?') && !init?.method)
        return makeJsonResponse({
          data: [{ ...LIST_ROW, flaggedAt: '2026-06-11T00:00:00Z', flagReason: 'old' }],
          pagination: { total: 1, limit: 50, offset: 0 },
        });
      if (url === `/client-ai/admin/sessions/${SESSION_ID}` && !init?.method)
        return makeJsonResponse(flaggedDetail);
      if (url === `/client-ai/admin/sessions/${SESSION_ID}/flag` && init?.method === 'DELETE')
        return makeJsonResponse({ success: true });
      return makeJsonResponse({ error: 'unexpected' }, false, 500);
    });

    render(<SessionsTab />);
    await row();
    await openRow();
    await waitFor(() => expect(screen.getByTestId('ai-office-session-unflag')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('ai-office-session-unflag'));
    fireEvent.click(screen.getByTestId('ai-office-unflag-confirm'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true)
    );
  });

  it('flagged-only filter adds flagged=true to the list query', async () => {
    mockApi();
    render(<SessionsTab />);
    await waitFor(() =>
      expect(screen.getByTestId('ai-office-sessions-flagged')).toBeInTheDocument()
    );
    fireEvent.click(screen.getByTestId('ai-office-sessions-flagged'));
    await waitFor(() => {
      const listCalls = fetchMock.mock.calls.filter(([u]) =>
        String(u).startsWith('/client-ai/admin/sessions?')
      );
      expect(String(listCalls[listCalls.length - 1]![0])).toContain('flagged=true');
    });
  });

  describe('transcript removed by retention (#4342 W4)', () => {
    const PURGED_AT = '2027-02-01T03:15:00Z';
    const purgedRow = { ...LIST_ROW, title: null, transcriptPurgedAt: PURGED_AT };
    const purgedDetail = {
      session: { ...DETAIL.session, title: null, transcriptPurgedAt: PURGED_AT },
      messages: [],
      toolExecutions: [],
    };

    it('labels the list row and shows the dated banner instead of "no messages"', async () => {
      mockApi(purgedRow, purgedDetail);
      render(<SessionsTab />);
      await openRow('Removed by retention');
      const banner = await screen.findByTestId('ai-office-session-transcript-purged');
      expect(banner).toHaveTextContent(/Transcript removed by retention on/);
      expect(banner).toHaveTextContent(/2027/);
      expect(screen.queryByText('No messages stored for this session.')).toBeNull();
    });

    it('renders unchanged when transcriptPurgedAt is null', async () => {
      mockApi({ ...LIST_ROW, transcriptPurgedAt: null }, { ...DETAIL, session: { ...DETAIL.session, transcriptPurgedAt: null } });
      render(<SessionsTab />);
      expect(await row()).not.toHaveTextContent('Removed by retention');
      await openRow();
      await screen.findByTestId('ai-office-redaction-creditCard');
      expect(screen.queryByTestId('ai-office-session-transcript-purged')).toBeNull();
    });
  });

  it('a session is a link that opens it, by keyboard and in a new tab too', async () => {
    mockApi();
    render(<SessionsTab />);
    const link = within(await row()).getByRole('link', { name: 'Q3 budget review' });
    expect(link.getAttribute('href')).toBe(`#sessions/${SESSION_ID}`);
    fireEvent.click(link);
    expect(await screen.findByTestId('ai-office-redaction-creditCard')).toBeInTheDocument();
    expect(window.location.hash).toBe(`#sessions/${SESSION_ID}`);
    expect(fetchMock.mock.calls.filter(([u]) => u === `/client-ai/admin/sessions/${SESSION_ID}`)).toHaveLength(1);
  });

  it('a link to a session opens it, and closing it leaves the list in the address', async () => {
    window.history.replaceState(null, '', `/ai-for-office#sessions/${SESSION_ID}`);
    mockApi();
    render(<SessionsTab />);
    expect(await screen.findByTestId('ai-office-redaction-creditCard')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('ai-office-redaction-creditCard')).toBeNull());
    expect(window.location.hash).toBe('#sessions');
  });

  it('Back from an open session shows the list again', async () => {
    window.history.replaceState(null, '', `/ai-for-office#sessions/${SESSION_ID}`);
    mockApi();
    render(<SessionsTab />);
    await screen.findByTestId('ai-office-redaction-creditCard');
    window.history.replaceState(null, '', '/ai-for-office#sessions');
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(screen.queryByTestId('ai-office-redaction-creditCard')).toBeNull();
  });

  it('never shows the transcript of the session opened before', async () => {
    const OTHER = '6f6f6f6f-1111-4222-8333-444455556666';
    mockApi();
    const answer = fetchMock.getMockImplementation()!;
    let releaseFirst = () => {};
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === `/client-ai/admin/sessions/${SESSION_ID}`) {
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return makeJsonResponse(DETAIL);
      }
      if (String(input) === `/client-ai/admin/sessions/${OTHER}`) {
        return makeJsonResponse({ session: { ...DETAIL.session, id: OTHER, title: 'Payroll' }, messages: [], toolExecutions: [] });
      }
      return answer(input, init);
    });
    window.history.replaceState(null, '', `/ai-for-office#sessions/${SESSION_ID}`);
    render(<SessionsTab />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === `/client-ai/admin/sessions/${SESSION_ID}`)).toBe(true));
    window.history.replaceState(null, '', `/ai-for-office#sessions/${OTHER}`);
    act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    expect(await screen.findByRole('heading', { name: 'Payroll' })).toBeInTheDocument();
    await act(async () => { releaseFirst(); });
    expect(screen.getByRole('heading', { name: 'Payroll' })).toBeInTheDocument();
    expect(screen.queryByTestId('ai-office-redaction-creditCard')).toBeNull();
  });

  it.each([
    ['flag', 'POST', null],
    ['unflag', 'DELETE', '2026-06-11T00:00:00Z'],
  ])('a late %s leaves the question about the session opened meanwhile open, and reads the list again', async (action, method, flaggedAt) => {
    const OTHER = '6f6f6f6f-1111-4222-8333-444455556666';
    mockApi(LIST_ROW, { ...DETAIL, session: { ...DETAIL.session, flaggedAt } });
    const answer = fetchMock.getMockImplementation()!;
    let release = () => {};
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === `/client-ai/admin/sessions/${SESSION_ID}/flag` && init?.method === method) await new Promise<void>((resolve) => { release = resolve; });
      if (String(input) === `/client-ai/admin/sessions/${OTHER}`) {
        return makeJsonResponse({ session: { ...DETAIL.session, id: OTHER, title: 'Payroll', flaggedAt }, messages: [], toolExecutions: [] });
      }
      return answer(input, init);
    });
    const lists = () => fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/client-ai/admin/sessions?')).length;
    const open = (id: string) => {
      window.history.replaceState(null, '', `/ai-for-office#sessions/${id}`);
      act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
    };
    render(<SessionsTab />);
    open(SESSION_ID);
    fireEvent.click(await screen.findByTestId(`ai-office-session-${action}`));
    fireEvent.click(screen.getByTestId(`ai-office-${action}-confirm`));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/flag'))).toBe(true));
    open(OTHER);
    await screen.findByRole('heading', { name: 'Payroll' });
    fireEvent.click(screen.getByTestId(`ai-office-session-${action}`));
    if (action === 'flag') fireEvent.change(screen.getByTestId('ai-office-flag-reason'), { target: { value: 'Card number' } });
    const before = lists();
    await act(async () => { release(); });
    await waitFor(() => expect(lists()).toBe(before + 1));
    expect(screen.getByTestId(`ai-office-${action}-confirm`)).toBeInTheDocument();
    if (action === 'flag') expect(screen.getByTestId('ai-office-flag-reason')).toHaveValue('Card number');
    expect(screen.getByRole('heading', { name: 'Payroll' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([u]) => u === `/client-ai/admin/sessions/${SESSION_ID}`)).toHaveLength(1);
  });

  it.each(['..%2Forgs', 'not-a-session', `${SESSION_ID}0`])('shows the list for an address without a session id (%s)', async (id) => {
    window.history.replaceState(null, '', `/ai-for-office#sessions/${id}`);
    mockApi();
    render(<SessionsTab />);
    await row();
    expect(fetchMock.mock.calls.filter(([u]) => String(u).startsWith('/client-ai/admin/sessions/'))).toEqual([]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says that the organizations could not be read, and reads them again', async () => {
    mockApi();
    const answer = fetchMock.getMockImplementation()!;
    let broken = true;
    fetchMock.mockImplementation(async (input, init) =>
      String(input) === '/client-ai/admin/orgs' && broken ? makeJsonResponse({}, false, 500) : answer(input, init));
    render(<SessionsTab />);
    const notice = await screen.findByTestId('ai-office-sessions-orgs-failed');
    expect(notice).toHaveTextContent('The organizations could not be loaded');
    broken = false;
    fireEvent.click(screen.getByTestId('ai-office-sessions-orgs-retry'));
    await waitFor(() => expect(screen.queryByTestId('ai-office-sessions-orgs-failed')).toBeNull());
    expect(screen.getByRole('option', { name: 'Contoso Accounting' })).toBeInTheDocument();
  });

  it('says that the users of the organization could not be read', async () => {
    mockApi(); // answers 500 for the users of an organization
    inHeader(ORG_ID);
    render(<SessionsTab />);
    expect(await screen.findByTestId('ai-office-sessions-users-failed')).toHaveTextContent('The users could not be loaded');
  });

  describe('the day filter', () => {
    const tz = process.env.TZ;
    beforeEach(() => { process.env.TZ = 'America/New_York'; });
    afterEach(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });

    it('covers the days as the person sees them, like the times in the table', async () => {
      mockApi();
      render(<SessionsTab />);
      fireEvent.change(screen.getByTestId('ai-office-sessions-from'), { target: { value: '2026-06-10' } });
      fireEvent.change(screen.getByTestId('ai-office-sessions-to'), { target: { value: '2026-06-11' } });
      await waitFor(() => {
        const query = new URL(String(reads('sessions').at(-1)![0]), 'http://x').searchParams;
        expect([query.get('from'), query.get('to')]).toEqual(['2026-06-10T04:00:00.000Z', '2026-06-12T03:59:59.999Z']);
      });
    });
  });

  const reads = (path: string) => fetchMock.mock.calls.filter(([u]) => String(u).startsWith(`/client-ai/admin/${path}?`));

  it('starts from the organization in the header, and "All organizations" reads them all', async () => {
    mockApi();
    inHeader(ORG_ID, [{ id: ORG_ID, name: 'Contoso Accounting' }]);
    render(<SessionsTab />);
    await waitFor(() => expect(reads('sessions')).not.toHaveLength(0));
    expect(screen.getByTestId('ai-office-sessions-org')).toHaveValue(ORG_ID);
    expect(String(reads('sessions')[0]![0])).toContain(`orgId=${ORG_ID}`);

    fireEvent.change(screen.getByTestId('ai-office-sessions-org'), { target: { value: '' } });
    await waitFor(() => expect(String(reads('sessions').at(-1)![0])).not.toContain('orgId='));
    expect(reads('sessions').at(-1)![1]).toMatchObject({ skipOrgIdInjection: true });
  });

  it('follows the header to another organization and ignores the late answer of the one before', async () => {
    mockApi();
    const answer = fetchMock.getMockImplementation()!;
    let releaseLate = () => {};
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input).startsWith('/client-ai/admin/sessions?') && String(input).includes(`orgId=${ORG_ID}`)) {
        const held = new Promise<void>((resolve) => { releaseLate = resolve; });
        return { ...makeJsonResponse({}), json: async () => { await held; return { rows: [], data: [] }; } } as Response;
      }
      return answer(input, init);
    });
    inHeader(ORG_ID);
    render(<SessionsTab />);
    await waitFor(() => expect(reads('sessions')).not.toHaveLength(0));
    act(() => inHeader('org-b'));
    await waitFor(() => expect(String(reads('sessions').at(-1)![0])).toContain('orgId=org-b'));
    await row();
    await act(async () => { releaseLate(); });
    expect(await row()).toBeInTheDocument();
  });

  describe('as a shared list', () => {
    /** 120 sessions, answered page by page as the server does. */
    const mockPages = () => {
      mockApi();
      const answer = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        if (!String(input).startsWith('/client-ai/admin/sessions?')) return answer(input, init);
        const query = new URL(String(input), 'http://x').searchParams;
        const [limit, offset] = [Number(query.get('limit')), Number(query.get('offset'))];
        const data = Array.from({ length: Math.min(limit, 120 - offset) }, (_, i) => ({
          ...LIST_ROW, id: i === 0 ? SESSION_ID : `row-${offset + i}`, title: `Session ${offset + i + 1}`,
        }));
        return makeJsonResponse({ data, pagination: { total: 120, limit, offset } });
      });
    };
    const lastQuery = () => String(reads('sessions').at(-1)![0]).split('?')[1];

    it('says how many of how many are shown, and offers neither a sort nor a search of one page', async () => {
      mockPages();
      render(<SessionsTab />);
      await row('Session 1');
      expect(screen.getByTestId('ai-office-sessions-list')).toHaveTextContent(/1\D+50\D+120/);
      expect(screen.queryByRole('button', { name: /^Sort by/ })).toBeNull();
      expect(screen.queryByRole('searchbox')).toBeNull();
    });

    it('a session opened on page 2 leaves page 2 behind it, and closing it does too', async () => {
      window.history.replaceState(null, '', '/ai-for-office#sessions&sessions.page=2&sessions.flagged=1');
      mockPages();
      render(<SessionsTab />);
      await openRow('Session 51');
      expect(await screen.findByTestId('ai-office-redaction-creditCard')).toBeInTheDocument();
      expect(window.location.hash).toBe(`#sessions/${SESSION_ID}&sessions.page=2&sessions.flagged=1`);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(window.location.hash).toBe('#sessions&sessions.page=2&sessions.flagged=1');
      expect(await row('Session 51')).toBeInTheDocument();
      expect(reads('sessions').map(([u]) => String(u).split('?')[1])).toEqual(['limit=50&offset=50&flagged=true']);
    });

    it('a copied link opens the session over the page and filter it was seen in', async () => {
      window.history.replaceState(null, '', `/ai-for-office#sessions/${SESSION_ID}&sessions.page=3&sessions.flagged=1`);
      mockPages();
      render(<SessionsTab />);
      expect(await screen.findByTestId('ai-office-redaction-creditCard')).toBeInTheDocument();
      expect(lastQuery()).toBe('limit=50&offset=100&flagged=true');
      expect(screen.getByTestId('ai-office-sessions-flagged')).toBeChecked();
    });

    it('another filter starts at page 1, with one request', async () => {
      window.history.replaceState(null, '', '/ai-for-office#sessions&sessions.page=2');
      mockPages();
      render(<SessionsTab />);
      await row('Session 51');
      fireEvent.click(screen.getByTestId('ai-office-sessions-flagged'));
      await row('Session 1');
      expect(reads('sessions').map(([u]) => String(u).split('?')[1])).toEqual(['limit=50&offset=50', 'limit=50&offset=0&flagged=true']);
      expect(window.location.hash).toBe('#sessions&sessions.flagged=1');
    });

    it('keeps the page, the rows and the open session after it was flagged', async () => {
      window.history.replaceState(null, '', `/ai-for-office#sessions/${SESSION_ID}&sessions.page=2`);
      mockPages();
      render(<SessionsTab />);
      fireEvent.click(await screen.findByTestId('ai-office-session-flag'));
      fireEvent.click(screen.getByTestId('ai-office-flag-confirm'));
      await waitFor(() => expect(reads('sessions')).toHaveLength(2));
      expect(lastQuery()).toBe('limit=50&offset=50');
      expect(await row('Session 51')).toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: 'Session transcript' })).toBeInTheDocument();
    });

    it('names the organization as a link while all are shown, and not beside the one that is chosen', async () => {
      mockApi();
      render(<SessionsTab />);
      expect(within(await row()).getByRole('link', { name: 'Contoso Accounting' })).toHaveAttribute('href', `/organizations/${ORG_ID}`);
      await screen.findByRole('option', { name: 'Contoso Accounting' });
      fireEvent.change(screen.getByTestId('ai-office-sessions-org'), { target: { value: ORG_ID } });
      await waitFor(() => expect(lastQuery()).toContain('orgId='));
      expect(within(await row()).queryByText('Contoso Accounting')).toBeNull();
    });

    it('puts neither the title nor the reason of a flag into a title attribute or the address', async () => {
      mockApi({ ...LIST_ROW, flaggedAt: '2026-06-11T00:00:00Z', flagReason: 'Names a salary' });
      const { container } = render(<SessionsTab />);
      await openRow();
      await screen.findByTestId('ai-office-redaction-creditCard');
      const titles = [...container.ownerDocument.querySelectorAll('[title]')].map((el) => el.getAttribute('title'));
      expect(titles.filter((text) => /budget|salary/i.test(text ?? ''))).toEqual([]);
      expect(window.location.href).not.toMatch(/budget|salary/i);
    });

    it('offers Flag to who may change an organization only', async () => {
      mockApi();
      signIn('organizations:read', 'ai_sessions:read_all');
      render(<SessionsTab />);
      await openRow();
      await screen.findByTestId('ai-office-redaction-creditCard');
      expect(screen.queryByTestId('ai-office-session-flag')).toBeNull();
    });

    it('asks before Escape drops a typed reason', async () => {
      mockApi();
      render(<SessionsTab />);
      await openRow();
      fireEvent.click(await screen.findByTestId('ai-office-session-flag'));
      fireEvent.change(screen.getByTestId('ai-office-flag-reason'), { target: { value: 'Card number' } });
      fireEvent.keyDown(screen.getByTestId('ai-office-flag-reason'), { key: 'Escape' });
      expect(await screen.findByTestId('settings-discard-dialog')).toBeInTheDocument();
      expect(screen.getByTestId('ai-office-flag-reason')).toHaveValue('Card number');
    });

    it('says that the sessions could not be read, and Retry reads them', async () => {
      mockApi();
      const answer = fetchMock.getMockImplementation()!;
      let broken = true;
      fetchMock.mockImplementation(async (input, init) =>
        String(input).startsWith('/client-ai/admin/sessions?') && broken ? makeJsonResponse({}, false, 500) : answer(input, init));
      render(<SessionsTab />);
      const retry = await screen.findByTestId('ai-office-sessions-list-state-retry');
      broken = false;
      fireEvent.click(retry);
      expect(await row()).toBeInTheDocument();
    });

    it('Back to page 2 from a filtered list shows page 2 again', async () => {
      window.history.replaceState(null, '', '/ai-for-office#sessions&sessions.page=2');
      mockPages();
      render(<SessionsTab />);
      await row('Session 51');
      window.history.pushState(null, '', '/ai-for-office#sessions&sessions.flagged=1');
      act(() => { window.dispatchEvent(new HashChangeEvent('hashchange')); });
      await row('Session 1');
      act(() => window.history.back());
      expect(await row('Session 51')).toBeInTheDocument();
      expect(window.location.hash).toContain('sessions.page=2');
    });

    it('a session flagged while the list still loads is shown as flagged', async () => {
      mockPages();
      const answer = fetchMock.getMockImplementation()!;
      let release = () => {};
      let first = true;
      let flagged = false;
      fetchMock.mockImplementation(async (input, init) => {
        if (String(input).startsWith('/client-ai/admin/sessions?') && first) {
          first = false;
          await new Promise<void>((resolve) => { release = resolve; });
          // What the server read before the flag was set.
          return answer(input, init);
        }
        if (String(input).endsWith('/flag')) flagged = true;
        if (flagged && String(input).startsWith('/client-ai/admin/sessions?')) {
          return makeJsonResponse({ data: [{ ...LIST_ROW, flaggedAt: '2026-06-11T00:00:00Z' }], pagination: { total: 1, limit: 50, offset: 0 } });
        }
        return answer(input, init);
      });
      window.history.replaceState(null, '', `/ai-for-office#sessions/${SESSION_ID}`);
      render(<SessionsTab />);
      fireEvent.click(await screen.findByTestId('ai-office-session-flag'));
      fireEvent.click(screen.getByTestId('ai-office-flag-confirm'));
      await waitFor(() => expect(showToast).toHaveBeenCalled());
      expect(reads('sessions')).toHaveLength(1);
      await act(async () => { release(); });
      await waitFor(() => expect(reads('sessions')).toHaveLength(2));
      await waitFor(() => expect(screen.getByTestId(`ai-office-sessions-list-table-row-${SESSION_ID}`)).toHaveTextContent('Flagged'));
    });
  });
});
