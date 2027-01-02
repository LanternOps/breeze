// Selecting findings and dismissing several at once, with the real service and
// runAction: only the requests are answered here.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { showToast } from '../shared/Toast';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import Feed from './FindingsFeed';

/** As on the page, whose Refresh reads the findings too. */
function FindingsFeed() {
  const [refreshes, setRefreshes] = useState(0);
  return (
    <>
      <button type="button" data-testid="findings-refresh" onClick={() => setRefreshes((n) => n + 1)}>Refresh</button>
      <Feed refreshes={refreshes} />
    </>
  );
}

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
/** Findings of a second organization. */
const otherOrg = new Set<string>();
let patched: Array<{ id: string; body: unknown }>;
let running: { now: number; most: number };

const full = (row: Row) => ({
  ...row, ...(otherOrg.has(row.id) ? { orgId: 'org-2', orgName: 'Globex' } : { orgId: 'org-1', orgName: 'Acme Corp' }), kind: 'log_correlation', semanticKey: row.id, severity: 'warning', summary: null, evidence: {},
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
  otherOrg.clear();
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
/** Gives the reason that is asked for, when the test gave none, and confirms. */
const confirm = () => {
  const reason = screen.getByTestId<HTMLTextAreaElement>('findings-dismiss-note');
  if (reason.value === '') fireEvent.change(reason, { target: { value: 'noise' } });
  fireEvent.click(screen.getByTestId('findings-dismiss-confirm'));
};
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
    server = [{ id: 'f1', title: 'A', status: 'open' }, { id: 'f2', title: 'B', status: 'dismissed' }];
    window.history.replaceState(null, '', link('status', ['open', 'dismissed'], 'in'));
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    expect(box('f1').checked).toBe(true);
    expect(box('f2')).toBeDisabled();
    act(() => {
      window.history.replaceState(null, '', link('status', 'dismissed'));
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

  it('sends nothing until a reason is given', async () => {
    render(<FindingsFeed />);
    await tick('f2');
    ask();
    expect(screen.getByRole('textbox', { name: 'Why are you dismissing this? (required)' })).toBeRequired();
    fireEvent.click(screen.getByTestId('findings-dismiss-confirm'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(patched).toEqual([]);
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
    expect(calls[0]![0].detail).toContain('Finding is already resolved: Finding 2 (Acme Corp)');
    expect(calls[0]![0].detail).toMatch(/answer.*: Finding 3 \(Acme Corp\)/);
    await waitFor(() => expect(screen.queryByTestId('finding-row-f1')).toBeNull());
    expect(box('f2').checked).toBe(true);
    expect(box('f3').checked).toBe(true);
    expect(box('f4').checked).toBe(false);
    expect(screen.getByTestId('findings-bulk-count')).toHaveTextContent('2 selected');
  });

  it('asks again about the ones that failed, with the reason that was typed, and closes when they are done', async () => {
    server = rows(3);
    answers.f2 = () => json({ error: 'Finding is already resolved' }, 400);
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    ask();
    fireEvent.change(screen.getByTestId('findings-dismiss-note'), { target: { value: 'printers of the old office' } });
    confirm();
    await toast();
    expect(screen.getByTestId('findings-dismiss-note')).toHaveValue('printers of the old office');
    await waitFor(() => expect(screen.getByTestId('findings-dismiss-note').closest('[role="dialog"]')).toHaveTextContent('Dismiss 1 finding'));
    delete answers.f2;
    confirm();
    await waitFor(() => expect(screen.queryByTestId('findings-dismiss-note')).toBeNull());
    await waitFor(() => expect(screen.queryByTestId('finding-row-f2')).toBeNull());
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
    expect((await toast())[0]![0].detail).toBe('no answer came, so it is not known whether it was dismissed: Finding 1 (Acme Corp)');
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
    await waitFor(() => expect(screen.getByTestId('findings-feed')).toHaveFocus());
  });

  it.each([
    ['nothing', () => new Response('', { status: 200 })],
    ['no id', () => json({})],
  ])('a 200 with %s in it is an outcome that is not known, never a success', async (_name, answer) => {
    answers.f1 = answer;
    answers.f2 = answer;
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    ask();
    confirm();
    const calls = await toast();
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({ type: 'error', message: '0 of 2 findings dismissed' });
    expect(calls[0]![0].detail).toMatch(/^no answer came/);
    // The reason stays; one that was dismissed after all leaves the question with the next read.
    await waitFor(() => expect(screen.getByTestId('findings-dismiss-note')).toBeEnabled());
    expect(screen.getByTestId('findings-dismiss-note')).toHaveValue('noise');
    expect(box('f1').checked).toBe(true);
  });

  it('puts the reason first and names at most three findings, then how many more', async () => {
    server = rows(5);
    for (const { id } of server) answers[id] = () => json({ error: 'Not now' }, 409);
    render(<FindingsFeed />);
    await tick('f1', 'f2', 'f3', 'f4', 'f5');
    ask();
    confirm();
    expect((await toast())[0]![0].detail).toBe('Not now: Finding 1 (Acme Corp), Finding 2 (Acme Corp), Finding 3 (Acme Corp) and 2 more');
  });

  it('gives every reason also with several of them and long titles', async () => {
    server = rows(7).map((f, i) => (i === 0 ? { ...f, title: 'T'.repeat(200) } : f));
    const reasons = ['One', 'One', 'Two', 'Two', 'Three', 'Four', 'Four'];
    server.forEach(({ id }, i) => { answers[id] = () => json({ error: reasons[i] }, 409); });
    render(<FindingsFeed />);
    await tick(...server.map((f) => f.id));
    ask();
    confirm();
    expect((await toast())[0]![0].detail).toBe(
      `One: ${'T'.repeat(39)}… (Acme Corp) and 1 more · Two: Finding 3 (Acme Corp) and 1 more · Three: Finding 5 (Acme Corp) · Four (2)`,
    );
  });

  it('says beside the reason that every finding gets it', async () => {
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    ask();
    expect(screen.getByTestId('findings-dismiss-note')).toHaveAccessibleDescription('The reason is stored on every finding that is dismissed.');
  });

  it('asks for the reason also for findings of several organizations, and says that each of them gets it', async () => {
    otherOrg.add('f2');
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    ask();
    expect(screen.getByTestId('findings-dismiss-note')).toHaveAccessibleDescription(/belong to several organizations/);
    fireEvent.click(screen.getByTestId('findings-dismiss-confirm'));
    expect(patched).toEqual([]);
    confirm();
    await toast();
    expect(patched.map((p) => p.body)).toEqual([{ action: 'dismiss', notes: 'noise' }, { action: 'dismiss', notes: 'noise' }]);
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
    render(<FindingsFeed />);
    await tick('f1');
    ask();
    confirm();
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    change(link('status', ['acknowledged', 'open'], 'in'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await tick('f2');
    // One run at a time.
    expect(screen.getByTestId('findings-bulk-action-dismiss')).toHaveAttribute('aria-disabled', 'true');
    server = server.filter((f) => f.id !== 'f1');
    await act(async () => { answer(json(full({ id: 'f1', title: 'Finding 1', status: 'dismissed' }))); });
    expect((await toast())[0]![0]).toMatchObject({ type: 'success', message: '1 finding dismissed' });
    await waitFor(() => expect(screen.queryByTestId('finding-row-f1')).toBeNull());
    expect(box('f2').checked).toBe(true);
    expect(screen.getByTestId('findings-bulk-action-dismiss')).not.toHaveAttribute('aria-disabled');
  });

  /** A read that answers after the question was asked, with `change` made on the server meanwhile. */
  const askDuringRead = (change: () => void) => {
    change();
    fireEvent.click(screen.getByTestId('findings-refresh'));
    ask();
  };
  const reason = () => screen.getByTestId<HTMLTextAreaElement>('findings-dismiss-note');

  it('the question stays for the findings that are left, with the typed reason, and says that some are gone', async () => {
    server = rows(4);
    otherOrg.add('f1');
    render(<FindingsFeed />);
    await tick('f1', 'f2', 'f3');
    askDuringRead(() => { server = server.filter((f) => f.id !== 'f1'); });
    expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 3 findings?');
    expect(screen.queryByText(/left the list/)).toBeNull();
    fireEvent.change(reason(), { target: { value: 'known noise' } });

    await waitFor(() => expect(screen.queryByTestId('finding-row-f1')).toBeNull());
    expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 2 findings?');
    expect(reason()).toHaveValue('known noise');
    // The hint is about the findings that are left, which are of one organization now.
    expect(reason()).toHaveAccessibleDescription('The reason is stored on every finding that is dismissed.');
    expect(within(screen.getByRole('dialog')).getByRole('status')).toHaveTextContent('1 selected finding left the list or was closed meanwhile. It is not dismissed.');
    expect(showToast).not.toHaveBeenCalled();

    // A second read that takes another one: both are counted.
    server = server.filter((f) => f.id !== 'f2');
    fireEvent.click(screen.getByTestId('findings-refresh'));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 1 finding?'));
    expect(within(screen.getByRole('dialog')).getByRole('status')).toHaveTextContent('2 selected findings left the list or were closed meanwhile. They are not dismissed.');

    confirm();
    await toast();
    expect(patched).toEqual([{ id: 'f3', body: { action: 'dismiss', notes: 'known noise' } }]);
  });

  it('a finding that somebody acknowledged meanwhile is still asked about', async () => {
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    askDuringRead(() => { server = server.map((f) => (f.id === 'f1' ? { ...f, status: 'acknowledged' } : f)); });
    await waitFor(() => expect(screen.getByTestId('finding-row-f1')).toHaveAccessibleName(expect.stringContaining('Acknowledged')));
    expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 2 findings?');
    expect(within(screen.getByRole('dialog')).getByRole('status')).toBeEmptyDOMElement();
  });

  it('a finding that was closed but stays in the list is gone from the question', async () => {
    window.history.replaceState(null, '', link('status', ['open', 'dismissed'], 'in'));
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    askDuringRead(() => { server = server.map((f) => (f.id === 'f1' ? { ...f, status: 'dismissed' } : f)); });
    await waitFor(() => expect(box('f1')).toBeDisabled());
    expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 1 finding?');
  });

  it('the question closes when none of its findings is left, and a message says why', async () => {
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    screen.getByTestId('findings-bulk-action-dismiss').focus();
    askDuringRead(() => { server = server.filter((f) => f.id === 'f3'); });
    expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 2 findings?');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(vi.mocked(showToast).mock.calls).toEqual([[
      { type: 'warning', message: 'Nothing was dismissed: every selected finding left the list or was closed meanwhile.' },
    ]]);
    expect(patched).toEqual([]);
    await waitFor(() => expect(screen.getByTestId('findings-feed')).toHaveFocus());
  });

  it('a read that answers while the findings are dismissed changes nothing in the question', async () => {
    let answer!: (r: Response) => void;
    answers.f1 = () => new Promise((r) => { answer = r; });
    render(<FindingsFeed />);
    await tick('f1', 'f2');
    ask();
    confirm();
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    server = server.filter((f) => f.id === 'f3');
    fireEvent.click(screen.getByTestId('findings-refresh'));
    await waitFor(() => expect(screen.queryByTestId('finding-row-f2')).toBeNull());
    expect(screen.getByRole('dialog')).toHaveTextContent('Dismiss 2 findings?');
    expect(showToast).not.toHaveBeenCalled();
    await act(async () => { answer(json(full({ id: 'f1', title: 'Finding 1', status: 'dismissed' }))); });
    expect(await toast()).toEqual([[expect.objectContaining({ type: 'success', message: '2 findings dismissed' })]]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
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
