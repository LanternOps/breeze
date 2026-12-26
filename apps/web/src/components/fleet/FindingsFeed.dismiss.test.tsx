// Selecting findings and dismissing several at once, with the real service and
// runAction: only the requests are answered here.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import FindingsFeed from './FindingsFeed';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('./FindingMembersList', () => ({ FindingMembersList: () => null }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface Row { id: string; status: string; title: string }
let server: Row[];
/** How PATCH answers for one finding, instead of dismissing it. */
let answers: Record<string, () => Response | Promise<Response>>;
let patched: Array<{ id: string; body: unknown }>;
let running: { now: number; most: number };

const full = (row: Row) => ({
  ...row, orgId: 'org-1', orgName: 'Acme Corp', kind: 'log_correlation', semanticKey: row.id, severity: 'warning', summary: null, evidence: {},
  deviceCount: 2, revision: 1, firstSeenAt: '2026-08-06T10:00:00.000Z', lastSeenAt: '2026-08-07T10:00:00.000Z', acknowledgedAt: null, acknowledgedBy: null,
  dismissedAt: null, dismissedBy: null, dismissNotes: null, resolvedAt: null, resolutionReason: null,
});
const rows = (n: number, status = 'open'): Row[] => Array.from({ length: n }, (_, i) => ({ id: `f${i + 1}`, title: `Finding ${i + 1}`, status }));
const may = (...permissions: Array<[string, string]>) =>
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: permissions.map(([resource, action]) => ({ resource, action })) } } as never);
const link = (field: string, value: unknown, operator = 'equals') => `#filters=${encodeListFilter({ operator: 'AND', conditions: [{ field, operator, value }] } as never)}`;

beforeEach(() => {
  window.history.replaceState(null, '', window.location.pathname);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizations: [], organizationsLoaded: true } as never);
  may(['devices', 'read'], ['devices', 'write']);
  server = rows(3);
  answers = {};
  patched = [];
  running = { now: 0, most: 0 };
  vi.mocked(showToast).mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (path, init) => {
    const url = new URL(String(path), 'http://x');
    if (init?.method === 'PATCH') {
      const id = url.pathname.split('/').pop()!;
      patched.push({ id, body: JSON.parse(String(init.body)) });
      running.now += 1;
      running.most = Math.max(running.most, running.now);
      await new Promise((r) => setTimeout(r, 1));
      running.now -= 1;
      if (answers[id]) return answers[id]!();
      server = server.map((f) => (f.id === id ? { ...f, status: 'dismissed' } : f));
      return json(full(server.find((f) => f.id === id)!));
    }
    if (url.pathname === '/fleet/findings') {
      const statuses = url.searchParams.get('status')!.split(',');
      const all = server.filter((f) => statuses.includes(f.status));
      const offset = Number(url.searchParams.get('offset'));
      return json({ findings: all.slice(offset, offset + Number(url.searchParams.get('limit'))).map(full), total: all.length });
    }
    return json({ ...full(server.find((f) => url.pathname.endsWith(`/${f.id}`))!), members: [], runs: [] });
  });
});

const box = (id: string) => screen.getByTestId(`finding-select-${id}`) as HTMLInputElement;
const tick = async (...ids: string[]) => {
  for (const id of ids) fireEvent.click(await screen.findByTestId(`finding-select-${id}`));
};
const ask = () => fireEvent.click(screen.getByTestId('findings-bulk-action-dismiss'));
const confirm = () => fireEvent.click(screen.getByTestId('findings-dismiss-confirm'));
const toast = async () => {
  await waitFor(() => expect(showToast).toHaveBeenCalled());
  return vi.mocked(showToast).mock.calls;
};

describe('who sees the boxes', () => {
  it('a person who may not change findings sees none', async () => {
    may(['devices', 'read']);
    render(<FindingsFeed />);
    await screen.findByTestId('finding-row-f1');
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('they appear when the permissions arrive, and an open part of the bar stays open', async () => {
    useAuthStore.setState({ user: null } as never);
    render(<FindingsFeed />);
    await screen.findByTestId('finding-row-f1');
    fireEvent.click(screen.getByTestId('findings-filter-bar-add'));
    fireEvent.change(screen.getByTestId('findings-filter-bar-fields-search'), { target: { value: 'sev' } });
    act(() => may(['*', '*']));
    expect(box('f1')).toBeTruthy();
    expect(screen.getByTestId('findings-filter-bar-fields-search')).toHaveValue('sev');
  });

  it('a list of closed findings has no boxes, and a closed one among open ones cannot be ticked', async () => {
    server = [{ id: 'f1', title: 'A', status: 'open' }, { id: 'f2', title: 'B', status: 'resolved' }];
    window.history.replaceState(null, '', link('status', ['open', 'resolved'], 'in'));
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    expect(box('f1').checked).toBe(true);
    expect(box('f2')).toBeDisabled();
    act(() => {
      window.history.replaceState(null, '', link('status', 'resolved'));
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(screen.queryByTestId('finding-row-f1')).toBeNull());
    await screen.findByTestId('finding-row-f2');
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});

describe('dismissing several findings', () => {
  it('asks once, with the number, sends one request for each and the note, and says how many', async () => {
    render(<FindingsFeed />);
    await tick('f1', 'f3');
    expect(screen.getByTestId('findings-bulk-count')).toHaveTextContent('2 selected');
    ask();
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('Dismiss 2 findings?');
    expect(patched).toEqual([]);
    fireEvent.change(within(dialog).getByTestId('findings-dismiss-note'), { target: { value: '  known issue ' } });
    confirm();

    const calls = await toast();
    expect(calls).toEqual([[expect.objectContaining({ type: 'success', message: '2 findings dismissed' })]]);
    expect(patched).toEqual([
      { id: 'f1', body: { action: 'dismiss', notes: 'known issue' } },
      { id: 'f3', body: { action: 'dismiss', notes: 'known issue' } },
    ]);
    await screen.findByText('Showing 1 of 1');
    expect(screen.queryByTestId('finding-row-f1')).toBeNull();
    expect(screen.queryByTestId('findings-bulk')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('the note is optional', async () => {
    render(<FindingsFeed />);
    await tick('f2');
    ask();
    expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 1 finding?');
    confirm();
    await toast();
    expect(patched).toEqual([{ id: 'f2', body: { action: 'dismiss' } }]);
  });

  it('sends at most five requests at a time', async () => {
    server = rows(12);
    render(<FindingsFeed />);
    await screen.findByTestId('finding-row-f1');
    fireEvent.click(screen.getByTestId('findings-select-loaded'));
    ask();
    confirm();
    await toast();
    expect(patched).toHaveLength(12);
    expect(running.most).toBe(5);
  });

  it('names the ones that failed, with the reason, in one message, and keeps them ticked', async () => {
    server = rows(4);
    answers.f2 = () => json({ error: 'Finding is already resolved' }, 400);
    answers.f3 = () => { throw new TypeError('Failed to fetch'); };
    render(<FindingsFeed />);
    await tick('f1', 'f2', 'f3');
    ask();
    confirm();
    const calls = await toast();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({ type: 'warning', message: '1 of 3 findings dismissed' });
    expect(calls[0]![0].detail).toContain('Finding 2 (Acme Corp): Finding is already resolved');
    expect(calls[0]![0].detail).toMatch(/Finding 3 \(Acme Corp\): .*answer/);
    await waitFor(() => expect(screen.queryByTestId('finding-row-f1')).toBeNull());
    expect(box('f2').checked).toBe(true);
    expect(box('f3').checked).toBe(true);
    expect(box('f4').checked).toBe(false);
    expect(screen.getByTestId('findings-bulk-count')).toHaveTextContent('2 selected');
  });

  it('does not say that one was not dismissed when the server broke off, and shows what became of it', async () => {
    answers.f1 = () => {
      server = server.map((f) => (f.id === 'f1' ? { ...f, status: 'dismissed' } : f));
      return json({ error: 'Bad gateway' }, 502);
    };
    render(<FindingsFeed />);
    await tick('f1');
    ask();
    confirm();
    expect((await toast())[0]![0].detail).toBe('Finding 1 (Acme Corp): no answer came, so it is not known whether it was dismissed');
    await waitFor(() => expect(screen.queryByTestId('finding-row-f1')).toBeNull());
    expect(screen.queryByTestId('findings-bulk')).toBeNull();
  });

  it('keyboard focus stays on the page part after all were dismissed', async () => {
    render(<FindingsFeed />);
    await tick('f1', 'f2', 'f3');
    screen.getByTestId('findings-bulk-action-dismiss').focus();
    ask();
    confirm();
    await screen.findByTestId('findings-empty');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { name: 'Fleet Findings' })).toHaveFocus();
  });

  it('says it when none was dismissed', async () => {
    answers.f1 = () => json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    render(<FindingsFeed />);
    await tick('f1');
    ask();
    confirm();
    const calls = await toast();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({ type: 'error', message: '0 of 1 findings dismissed' });
    expect(calls[0]![0].detail).toContain('Multi-factor authentication is required');
  });

  it('an ended session is the login page alone: no message, and no further request', async () => {
    server = rows(12);
    for (const { id } of server) answers[id] = () => json({ error: 'Unauthorized' }, 401);
    render(<FindingsFeed />);
    await screen.findByTestId('finding-row-f1');
    fireEvent.click(screen.getByTestId('findings-select-loaded'));
    ask();
    confirm();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patched.length).toBeLessThan(12);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('takes no second press, and stays open while it runs', async () => {
    let answer!: (r: Response) => void;
    answers.f1 = () => new Promise((r) => { answer = r; });
    render(<FindingsFeed />);
    await tick('f1');
    ask();
    confirm();
    confirm();
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => { answer(json(full({ id: 'f1', title: 'Finding 1', status: 'dismissed' }))); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patched).toHaveLength(1);
  });

  it('acts only on the findings that are ticked and loaded', async () => {
    server = rows(60);
    render(<FindingsFeed />);
    await screen.findByText('Showing 50 of 60');
    fireEvent.click(screen.getByTestId('findings-select-loaded'));
    expect(screen.getByTestId('findings-bulk-count')).toHaveTextContent('50 selected');
    fireEvent.click(screen.getByTestId('findings-load-more'));
    await screen.findByText('Showing 60 of 60');
    // Loading more keeps the ticks and adds none.
    expect(screen.getByTestId('findings-bulk-count')).toHaveTextContent('50 selected');

    // One that someone else dismissed is gone after a refresh, with its tick.
    server = server.filter((f) => f.id !== 'f1');
    fireEvent.click(screen.getByTestId('findings-refresh'));
    await screen.findByText('Showing 59 of 59');
    expect(screen.getByTestId('findings-bulk-count')).toHaveTextContent('49 selected');
  });
});

describe('the ticks and the question belong to the list on screen', () => {
  const change = (hash: string) => act(() => {
    window.history.replaceState(null, '', hash);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });

  it('another filter drops the ticks and the open question', async () => {
    render(<FindingsFeed />);
    await tick('f1');
    ask();
    expect(screen.getByRole('dialog')).toBeTruthy();
    change(link('severity', 'warning'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('findings-bulk')).toBeNull();
    await screen.findByTestId('finding-row-f1');
    expect(box('f1').checked).toBe(false);
    // Nor do they come back with the first filter.
    change(window.location.pathname);
    await screen.findByTestId('finding-row-f1');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(box('f1').checked).toBe(false);
    expect(patched).toEqual([]);
  });

  it('a filter changed while findings are dismissed keeps its own list, and the outcome is still said', async () => {
    let answer!: (r: Response) => void;
    answers.f1 = () => new Promise((r) => { answer = r; });
    server.push({ id: 'f9', title: 'Old', status: 'resolved' });
    render(<FindingsFeed />);
    await tick('f1');
    ask();
    confirm();
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    change(link('status', ['acknowledged', 'open', 'resolved'], 'in'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await tick('f2');
    // One run at a time.
    expect(screen.getByTestId('findings-bulk-action-dismiss')).toHaveAttribute('aria-disabled', 'true');
    server = server.filter((f) => f.id !== 'f1');
    await act(async () => { answer(json(full({ id: 'f1', title: 'Finding 1', status: 'dismissed' }))); });
    expect((await toast())[0]![0]).toMatchObject({ type: 'success', message: '1 finding dismissed' });
    await waitFor(() => expect(screen.queryByTestId('finding-row-f1')).toBeNull());
    expect(screen.getByTestId('finding-row-f9')).toBeTruthy();
    expect(box('f2').checked).toBe(true);
    expect(screen.getByTestId('findings-bulk-action-dismiss')).not.toHaveAttribute('aria-disabled');
  });

  it('a filter that is held leaves nothing to act on', async () => {
    render(<FindingsFeed />);
    await tick('f1');
    change('#filters=broken');
    expect(await screen.findByTestId('findings-held')).toBeTruthy();
    expect(screen.queryByTestId('findings-bulk')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('another organization drops them too', async () => {
    render(<FindingsFeed />);
    await tick('f1');
    act(() => useOrgStore.setState({ currentOrgId: 'org-2', allOrgs: false } as never));
    await screen.findByTestId('finding-row-f1');
    expect(box('f1').checked).toBe(false);
  });

  it('a ticked finding that was closed in its drawer is no longer ticked, also when the list still shows it', async () => {
    window.history.replaceState(null, '', link('status', ['open', 'dismissed'], 'in'));
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    fireEvent.click(screen.getByTestId('finding-row-f1'));
    fireEvent.click(await screen.findByTestId('finding-dismiss'));
    fireEvent.change(screen.getByTestId('finding-dismiss-notes'), { target: { value: 'known' } });
    fireEvent.click(screen.getByTestId('finding-dismiss-confirm'));
    await waitFor(() => expect(box('f1')).toBeDisabled());
    await waitFor(() => expect(box('f1').checked).toBe(false));
    expect(screen.getByTestId('findings-bulk-count')).toHaveTextContent('1 selected');
  });

  it('opening a finding ticks nothing, and a tick opens nothing', async () => {
    render(<FindingsFeed />);
    await tick('f1');
    expect(screen.queryByTestId('finding-drawer')).toBeNull();
    fireEvent.click(screen.getByTestId('finding-row-f2'));
    await screen.findByTestId('finding-drawer');
    expect(box('f2').checked).toBe(false);
    expect(box('f1').checked).toBe(true);
  });
});
