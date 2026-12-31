import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RecoveryBootstrapTab from './RecoveryBootstrapTab';
import { signedInToken } from './recoveryTokens';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { encodeListFilter } from '../shared/list/listFilterCodec';
import { showToast } from '../shared/Toast';

vi.mock('../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('../shared/Toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shared/Toast')>()),
  showToast: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const toasts = () => vi.mocked(showToast).mock.calls.map(([toast]) => `${toast.type}: ${toast.message}`);

const json = (payload: unknown, status = 200): Response =>
  ({ ok: status < 400, status, statusText: '', json: async () => payload }) as unknown as Response;

const SECRET = `brz_rec_${'ab12'.repeat(16)}`;
const DEVICES = ['Cedar', 'Aspen', 'Birch'];
const token = (n: number, extra: object = {}) => ({
  id: `token-${n}`, deviceId: `device-${n}`, device: { displayName: DEVICES[n - 1] ?? `Device ${n}`, hostname: null },
  snapshotId: 's1', restoreType: 'full', status: 'active',
  createdAt: new Date(Date.UTC(2026, 2, 31) - n * 60_000).toISOString(), expiresAt: '2099-04-01T10:00:00Z', ...extra,
});
const page = (rows: unknown[], total = rows.length) => () => json({ data: rows, pagination: { limit: 100, offset: 0, count: rows.length, total } });
const many = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => token(from + i));

const FIRST = 'GET /backup/bmr/tokens?limit=100';
let answers: Record<string, () => Response | Promise<Response>>;
const asked = (key: string) => fetchMock.mock.calls.filter(([url, init]) => `${init?.method ?? 'GET'} ${String(url)}` === key).length;

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  window.location.hash = '#recovery-bootstrap';
  useOrgStore.setState({ currentOrgId: 'org-a' });
  answers = { [FIRST]: page([token(1), token(2), token(3)]) };
  fetchMock.mockImplementation(async (input, init) => answers[`${init?.method ?? 'GET'} ${String(input)}`]?.() ?? json({ data: [] }));
});
afterEach(() => {
  useOrgStore.setState({ currentOrgId: null });
  useAuthStore.setState({ user: null });
});

/** The list as a table; the phone's cards say the same once more. */
const table = () => screen.findByRole('table', { name: 'Token catalog' });
const shown = () => [...document.querySelectorAll('[data-testid="recovery-tokens"] tbody tr')].map((row) => /token-\d+/.exec(row.textContent ?? '')?.[0]);
const rowOf = (id: string) => [...document.querySelectorAll<HTMLElement>('[data-testid="recovery-tokens"] tbody tr')].find((row) => row.textContent?.includes(id))!;
const choose = (id: string, action: string) => {
  fireEvent.click(within(rowOf(id)).getByRole('button', { name: /^Actions for/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: new RegExp(`^${action}`) }));
};
/** The revoke of a token, with its question answered. */
const revoke = async (id: string) => {
  choose(id, 'Revoke');
  fireEvent.click(await screen.findByTestId('recovery-token-revoke-confirm'));
};
const start = async () => {
  render(<RecoveryBootstrapTab />);
  await table();
};
const createToken = async () => {
  await screen.findByRole('option', { name: /Nightly/ });
  fireEvent.change(document.getElementById('recovery-bootstrap-snapshot')!, { target: { value: 's1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
  await waitFor(() => expect(shown()).toContain('token-7'));
};
const withNewToken = () => {
  answers['GET /backup/snapshots'] = () => json({ data: [{ id: 's1', label: 'Nightly', createdAt: '2026-03-28T09:10:00Z' }] });
  answers['POST /backup/bmr/tokens'] = () => json(token(7, { token: SECRET, createdAt: '2026-04-02T10:00:00Z' }), 201);
};

describe('the list of recovery tokens (SF5)', () => {
  it('starts with the newest and sorts by a column', async () => {
    await start();
    expect(shown()).toEqual(['token-1', 'token-2', 'token-3']);
    fireEvent.click(within(await table()).getByRole('button', { name: /Sort by Device/ }));
    expect(shown()).toEqual(['token-2', 'token-3', 'token-1']);
  });

  it('shows a page at a time and lets a column be left out', async () => {
    answers[FIRST] = page(many(1, 60));
    await start();
    expect(shown()).toHaveLength(50);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(shown()).toHaveLength(10);
    expect(within(await table()).getByRole('columnheader', { name: /Expires/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Columns/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide Expires' }));
    expect(within(await table()).queryByRole('columnheader', { name: /Expires/ })).toBeNull();
  });

  it('says that only a part is loaded and offers no order until all is', async () => {
    answers[FIRST] = page(many(1, 100), 101);
    answers['GET /backup/bmr/tokens?limit=100&offset=100'] = page([token(101)], 101);
    await start();
    expect(screen.getByTestId('recovery-tokens-count')).toHaveTextContent('100 of 101 tokens loaded');
    expect(screen.getByTestId('recovery-search-cut')).toHaveTextContent('Search and filters only cover the tokens loaded so far');
    expect(within(await table()).queryByRole('button', { name: /Sort by Device/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Load more tokens' }));
    await waitFor(() => expect(screen.queryByTestId('recovery-search-cut')).toBeNull());
    expect(within(await table()).getByRole('button', { name: /Sort by Device/ })).toBeTruthy();
  });

  it('calls a token expired once its time is up, in the row, the filter and the details', async () => {
    answers[FIRST] = page([token(1, { expiresAt: '2026-01-01T00:00:00Z' }), token(2)]);
    window.location.hash = `#recovery-bootstrap&tokens.filters=${encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'expired' }] })}`;
    await start();
    expect(shown()).toEqual(['token-1']);
    expect(rowOf('token-1')).toHaveTextContent('Expired');
    expect(screen.getByTestId('recovery-token-details')).toHaveTextContent('StatusExpired');
  });

  it('finds the tokens a recovery uses', async () => {
    answers[FIRST] = page([token(1), token(2, { status: 'authenticated' })]);
    await start();
    fireEvent.click(screen.getByRole('button', { name: 'In use' }));
    expect(shown()).toEqual(['token-2']);
  });
});

describe('the address of the list (SF7)', () => {
  it('brings back search, filter, order and the open token', async () => {
    const filter = encodeListFilter({ operator: 'AND', conditions: [{ field: 'type', operator: 'equals', value: 'full' }] });
    window.location.hash = `#recovery-bootstrap&tokens.filters=${filter}&tokens.q=token&tokens.sort=device.desc&tokens.open=token-2`;
    answers[FIRST] = page([token(1), token(2), token(3), token(4, { restoreType: 'selective' })]);
    await start();
    expect(shown()).toEqual(['token-1', 'token-3', 'token-2']);
    expect(screen.getByTestId('recovery-tokens-filter-search')).toHaveValue('token');
    expect(screen.getByTestId('recovery-token-details')).toHaveTextContent('token-2');
  });

  it('keeps the search and the open token in it', async () => {
    await start();
    fireEvent.change(screen.getByTestId('recovery-tokens-filter-search'), { target: { value: 'birch' } });
    expect(shown()).toEqual(['token-3']);
    fireEvent.click(within(rowOf('token-3')).getByRole('button', { name: /^View/ }));
    await waitFor(() => expect(window.location.hash).toContain('tokens.open=token-3'));
    expect(window.location.hash).toContain('tokens.q=birch');
    expect(window.location.hash.startsWith('#recovery-bootstrap')).toBe(true);
    expect(screen.getByTestId('recovery-token-details')).toHaveTextContent('token-3');
    expect(rowOf('token-3')).toHaveTextContent('Details shown below');
  });

  it('reads on to the page that it names', async () => {
    window.location.hash = '#recovery-bootstrap&tokens.page=3&tokens.size=50';
    answers[FIRST] = page(many(1, 100), 200);
    answers['GET /backup/bmr/tokens?limit=100&offset=100'] = page(many(101, 200), 200);
    await start();
    expect(shown()[0]).toBe('token-101');
    expect(window.location.hash).toContain('tokens.page=3');
  });

  it('opens a token that lies behind the loaded ones', async () => {
    window.location.hash = '#recovery-bootstrap&tokens.open=token-150';
    answers[FIRST] = page(many(1, 100), 200);
    answers['GET /backup/bmr/tokens/token-150'] = () => json(token(150));
    await start();
    await waitFor(() => expect(screen.getByTestId('recovery-token-details')).toHaveTextContent('token-150'));
    expect(asked('GET /backup/bmr/tokens/token-150')).toBe(1);
  });

  it('says that a token of a link was not found, and shows no other one as if it were it', async () => {
    window.location.hash = '#recovery-bootstrap&tokens.open=token-99';
    let answer!: (r: Response) => void;
    answers['GET /backup/bmr/tokens/token-99'] = () => new Promise((resolve) => { answer = resolve; });
    await start();
    expect(screen.getByTestId('recovery-token-details')).not.toHaveTextContent('token-1');
    await act(async () => answer(json({ error: 'Recovery token not found' }, 404)));
    expect(screen.getByTestId('recovery-linked-token-not-found')).toHaveTextContent('was not found');
    expect(window.location.hash).not.toContain('tokens.open');
  });

  it('offers a linked token again when it could not be read', async () => {
    window.location.hash = '#recovery-bootstrap&tokens.open=token-99';
    answers['GET /backup/bmr/tokens/token-99'] = () => json({}, 503);
    await start();
    const failed = await screen.findByTestId('recovery-linked-token-error');
    answers['GET /backup/bmr/tokens/token-99'] = () => json(token(99));
    fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByTestId('recovery-token-details')).toHaveTextContent('token-99'));
    expect(screen.queryByTestId('recovery-linked-token-error')).toBeNull();
  });

  it('never holds the secret: not from a new token, nor from a search for it', async () => {
    withNewToken();
    await start();
    await createToken();
    const list = screen.getByTestId('recovery-token-list');
    expect(document.body.textContent).toContain(SECRET);
    expect(list.innerHTML).not.toContain(SECRET);
    for (const pasted of [SECRET, ` ${SECRET.toUpperCase()}`, SECRET.slice(8), 'ABC-DEF-GH2']) {
      fireEvent.change(screen.getByTestId('recovery-tokens-filter-search'), { target: { value: pasted } });
      expect(window.location.hash).not.toContain('tokens.q');
      expect(screen.getByTestId('recovery-search-secret')).toHaveTextContent('not kept');
    }
    fireEvent.change(screen.getByTestId('recovery-tokens-filter-search'), { target: { value: 'cedar' } });
    expect(screen.queryByTestId('recovery-search-secret')).toBeNull();
    expect(decodeURIComponent(window.location.href) + JSON.stringify({ ...window.localStorage })).not.toContain(SECRET);
  });
});

it('finds a device whose name has the shape of a one-time code', async () => {
  answers[FIRST] = page([token(1), token(2, { device: { displayName: 'LAB-SRV-001', hostname: null } })]);
  await start();
  fireEvent.change(screen.getByTestId('recovery-tokens-filter-search'), { target: { value: 'lab-srv-001' } });
  await waitFor(() => expect(shown()).toEqual(['token-2']));
  expect(screen.queryByTestId('recovery-search-secret')).toBeNull();
});

describe('the list when its first read failed', () => {
  it('offers no order and says that it covers only what is loaded, although a linked token is there', async () => {
    window.location.hash = '#recovery-bootstrap&tokens.open=token-99';
    answers[FIRST] = () => json({}, 503);
    answers['GET /backup/bmr/tokens/token-99'] = () => json(token(99));
    await start();
    await waitFor(() => expect(shown()).toEqual(['token-99']));
    expect(within(await table()).queryByRole('button', { name: /Sort by Device/ })).toBeNull();
    expect(screen.getByTestId('recovery-search-cut')).toBeInTheDocument();
  });
});

describe('what the token actions say (SF6)', () => {
  const NO_ANSWER = () => Promise.reject(new TypeError('Failed to fetch'));

  it('Refresh says that the token was read, or why it was not', async () => {
    await start();
    answers['GET /backup/bmr/tokens/token-1'] = () => json(token(1, { status: 'used' }));
    choose('token-1', 'Refresh');
    await waitFor(() => expect(toasts()).toEqual(['success: Token token-1 was read again. Status: Used.']));
    expect(rowOf('token-1')).toHaveTextContent('Used');
    answers['GET /backup/bmr/tokens/token-1'] = () => json({ error: 'Recovery token not found' }, 404);
    choose('token-1', 'Refresh');
    await waitFor(() => expect(toasts()[1]).toBe('error: Recovery token not found'));
  });

  it('Revoke without an answer is not called a failure: the token is read again', async () => {
    await start();
    answers['DELETE /backup/bmr/tokens/token-1'] = NO_ANSWER;
    answers['GET /backup/bmr/tokens/token-1'] = () => json(token(1));
    await revoke('token-1');
    await waitFor(() => expect(toasts()).toEqual(['warning: No usable answer came for token token-1, so it is not known whether it was revoked. It was read again and is not revoked now.']));
    expect(asked('GET /backup/bmr/tokens/token-1')).toBe(1);
    expect(screen.queryByTestId('recovery-token-revoke-dialog')).toBeNull();
    expect(rowOf('token-1')).toHaveTextContent('Active');
  });

  it('Revoke whose answer was lost shows the token as revoked when the server says so', async () => {
    await start();
    answers['DELETE /backup/bmr/tokens/token-1'] = () => json({}, 502);
    answers['GET /backup/bmr/tokens/token-1'] = () => json(token(1, { status: 'revoked' }));
    await revoke('token-1');
    await waitFor(() => expect(toasts()).toEqual(['success: Recovery token revoked.']));
    expect(rowOf('token-1')).toHaveTextContent('Revoked');
  });

  it('Revoke says so when the token cannot be read again either', async () => {
    await start();
    answers['DELETE /backup/bmr/tokens/token-1'] = NO_ANSWER;
    answers['GET /backup/bmr/tokens/token-1'] = NO_ANSWER;
    await revoke('token-1');
    await waitFor(() => expect(toasts()).toEqual(['warning: No usable answer came for token token-1, so it is not known whether it was revoked. It could not be read again either: refresh it before you rely on it.']));
  });

  it.each([
    ['says that it signed in', () => json({ authenticatedAt: '2026-04-02T10:01:00Z', bootstrap: { version: 1 } }), 'success: Bootstrap preview loaded. The token now has a recovery session.', 1],
    ['gives the reason of the server, also when that is a 401', () => json({ error: 'Token is used' }, 401), 'error: Token is used', 1],
    ['without an answer says that the outcome is not known, and reads the token again', NO_ANSWER, 'warning: No usable answer came for the preview of token token-7, so it is not known whether it signed in. Check the token before you preview it again.', 2],
  ] as const)('Preview %s', async (_name, answer, toast, reads) => {
    withNewToken();
    answers['GET /backup/bmr/tokens/token-7'] = () => json(token(7));
    await start();
    await createToken();
    vi.mocked(showToast).mockClear();
    answers['POST /backup/bmr/recover/authenticate'] = answer;
    choose('token-7', 'Preview');
    await waitFor(() => expect(toasts()).toEqual([toast]));
    expect(asked('GET /backup/bmr/tokens/token-7')).toBe(reads);
  });

  /** A 200 whose body cannot be read, such as the page of a proxy. */
  const UNREADABLE = () => ({ ok: true, status: 200, statusText: '', json: async () => { throw new SyntaxError('Unexpected token <'); } }) as unknown as Response;

  it('Refresh does not call an unreadable answer a success', async () => {
    answers[FIRST] = page([token(1, { status: 'revoked' })]);
    await start();
    answers['GET /backup/bmr/tokens/token-1'] = UNREADABLE;
    choose('token-1', 'Refresh');
    await waitFor(() => expect(toasts()).toEqual(['error: Failed to refresh token']));
    expect(rowOf('token-1')).toHaveTextContent('Revoked');
  });

  it('Preview does not call an unreadable answer a success: whether the token signed in is not known', async () => {
    withNewToken();
    answers['GET /backup/bmr/tokens/token-7'] = () => json(token(7));
    await start();
    await createToken();
    vi.mocked(showToast).mockClear();
    answers['POST /backup/bmr/recover/authenticate'] = UNREADABLE;
    choose('token-7', 'Preview');
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toContain('not known whether it signed in');
  });

  it('Create bundle does not call an unreadable answer a success', async () => {
    await start();
    answers['POST /backup/bmr/media'] = UNREADABLE;
    fireEvent.click(screen.getByRole('button', { name: 'Create bundle' }));
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(toasts()[0]).toContain('not known whether the bundle build started');
  });

  it.each([
    ['Refresh', 'GET /backup/bmr/tokens/token-1', json(token(1))],
    ['Refresh', 'GET /backup/bmr/tokens/token-1', json({ error: 'no' }, 404)],
    ['Revoke', 'DELETE /backup/bmr/tokens/token-1', json({ id: 'token-1', status: 'revoked' })],
    ['Revoke', 'DELETE /backup/bmr/tokens/token-1', json({ error: 'no' }, 403)],
    ['Create bundle', 'POST /backup/bmr/media', json({ id: 'm1', status: 'pending' }, 202)],
    ['Create bundle', 'POST /backup/bmr/media', json({ error: 'no' }, 409)],
  ])('%s says nothing in the organization that came into view meanwhile (%s)', async (action, key, late) => {
    await start();
    let answer!: (response: Response) => void;
    answers[key] = () => new Promise((resolve) => { answer = resolve; });
    if (action === 'Revoke') await revoke('token-1');
    else if (action === 'Refresh') choose('token-1', 'Refresh');
    else fireEvent.click(screen.getByRole('button', { name: 'Create bundle' }));
    await waitFor(() => expect(asked(key)).toBe(1));
    act(() => useOrgStore.setState({ currentOrgId: 'org-b' }));
    await table();
    await act(async () => { answer(late); await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(toasts()).toEqual([]);
  });

  it('Preview says why it cannot run for a token made earlier', async () => {
    await start();
    fireEvent.click(within(rowOf('token-1')).getByRole('button', { name: /^Actions for/ }));
    const item = screen.getByRole('menuitem', { name: /^Preview/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('only possible on the page where the token was just created');
  });

  it.each([
    ['says that it started', () => json({ id: 'm1', tokenId: 'token-1', platform: 'linux', architecture: 'amd64', status: 'pending' }), 'success: The recovery bundle is being built.', 2],
    ['gives the reason of the server', () => json({ error: 'Token is not active' }, 409), 'error: Token is not active', 1],
    ['without an answer says that the outcome is not known, and reads the bundles again', NO_ANSWER, 'warning: No usable answer came, so it is not known whether the bundle build started. The bundles were read again.', 2],
  ] as const)('Create bundle %s', async (_name, answer, toast, reads) => {
    await start();
    answers['POST /backup/bmr/media'] = answer;
    fireEvent.click(screen.getByRole('button', { name: 'Create bundle' }));
    await waitFor(() => expect(toasts()).toEqual([toast]));
    expect(asked('GET /backup/bmr/media?limit=100')).toBe(reads);
  });
});

/** An answer that comes when the test says so. */
const later = (key: string) => {
  let give!: (response: Response) => void;
  answers[key] = () => new Promise((resolve) => { give = resolve; });
  return async (response: Response) => act(async () => { give(response); await new Promise((resolve) => setTimeout(resolve, 0)); });
};
const search = () => screen.getByTestId('recovery-tokens-filter-search') as HTMLInputElement;
const range = () => screen.getByTestId('recovery-tokens-pager-range');

describe('a secret and the search', () => {
  it.each([
    ['a token', SECRET],
    ['a token without its prefix', SECRET.slice(8)],
    ['a part of a token', SECRET.slice(20, 52)],
    ['a one-time code', 'ABC-DEF-GH2'],
  ])('takes %s out of an address that already holds it, and adds no history entry', async (_name, secret) => {
    window.location.hash = `#recovery-bootstrap&tokens.q=${secret}`;
    const entries = window.history.length;
    await start();
    await waitFor(() => expect(window.location.hash).not.toContain('tokens.q'));
    expect(screen.getByTestId('recovery-search-secret')).toHaveTextContent('not kept');
    expect(search()).toHaveValue('');
    expect(shown()).toHaveLength(3);
    expect(window.history.length).toBe(entries);
  });

  it('keeps the name of a device in the address although it has the shape of a code', async () => {
    window.location.hash = '#recovery-bootstrap&tokens.q=lab-srv-001';
    answers[FIRST] = page([token(1), token(2, { device: { displayName: 'LAB-SRV-001', hostname: null } })]);
    await start();
    await waitFor(() => expect(shown()).toEqual(['token-2']));
    expect(window.location.hash).toContain('tokens.q=lab-srv-001');
  });

  it('empties the field and keeps the focus in it when a secret is pasted', async () => {
    await start();
    search().focus();
    fireEvent.change(search(), { target: { value: SECRET } });
    expect(search()).toHaveValue('');
    expect(search()).toHaveFocus();
    fireEvent.change(search(), { target: { value: 'ABC-DEF-GH2' } });
    expect(search()).toHaveValue('');
  });

  it('refuses a part of a token, and a code that only the note of a target holds', async () => {
    withNewToken();
    answers['POST /backup/bmr/tokens'] = () => json(token(7, { targetConfig: { note: 'code abc-def-gh2' } }), 201);
    await start();
    await createToken();
    for (const pasted of [SECRET.slice(20, 52), 'abc-def-gh2']) {
      fireEvent.change(search(), { target: { value: 'cedar' } });
      fireEvent.change(search(), { target: { value: pasted } });
      expect(window.location.hash).not.toContain('tokens.q');
      expect(screen.getByTestId('recovery-search-secret')).toBeInTheDocument();
    }
  });
});

describe('an answer to Revoke that does not say what it should', () => {
  it.each([
    ['cannot be read', () => ({ ok: true, status: 200, statusText: '', json: async () => { throw new SyntaxError('Unexpected token <'); } }) as unknown as Response],
    ['is about another token', () => json({ id: 'token-2', status: 'revoked' })],
    ['names another status', () => json({ id: 'token-1', status: 'active' })],
  ])('that %s is no success: the token is read again', async (_name, answer) => {
    await start();
    answers['DELETE /backup/bmr/tokens/token-1'] = answer;
    answers['GET /backup/bmr/tokens/token-1'] = () => json(token(1));
    await revoke('token-1');
    await waitFor(() => expect(toasts()).toEqual([expect.stringContaining('It was read again and is not revoked now.')]));
    expect(toasts()[0]).toMatch(/^warning/);
    expect(rowOf('token-1')).toHaveTextContent('Active');
  });

  it('sends one request for a double click on the question', async () => {
    await start();
    const answer = later('DELETE /backup/bmr/tokens/token-1');
    choose('token-1', 'Revoke');
    const confirm = await screen.findByTestId('recovery-token-revoke-confirm');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await answer(json({ id: 'token-1', status: 'revoked' }));
    expect(asked('DELETE /backup/bmr/tokens/token-1')).toBe(1);
    expect(toasts()).toEqual(['success: Recovery token revoked.']);
  });
});

describe('a token after its Preview', () => {
  const SIGNED_IN = { authenticatedAt: '2026-04-02T10:01:00Z', bootstrap: { version: 1 } };

  it('is in use: in the row, the filter and the reason beside Create bundle', async () => {
    withNewToken();
    answers['GET /backup/bmr/tokens/token-7'] = () => json(token(7));
    answers['POST /backup/bmr/recover/authenticate'] = () => json(SIGNED_IN);
    await start();
    await createToken();
    choose('token-7', 'Preview');
    await waitFor(() => expect(rowOf('token-7')).toHaveTextContent('In use'));
    expect(screen.getByRole('button', { name: 'Create bundle' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'In use' }));
    expect(shown()).toEqual(['token-7']);
  });

  it.each([
    ['active', { status: 'active' }, 'authenticated'],
    ['used and not completed', { status: 'used' }, 'authenticated'],
    ['used and completed', { status: 'used', completedAt: '2026-04-02T10:00:00Z' }, 'used'],
  ])('that was %s has the status that the server gives it', (_name, before, after) => {
    expect(signedInToken({ id: 'token-1', ...before }).status).toBe(after);
  });

  const previewing = async () => {
    withNewToken();
    answers['GET /backup/bmr/tokens/token-7'] = () => json(token(7));
    await start();
    await createToken();
    const answer = later('POST /backup/bmr/recover/authenticate');
    choose('token-7', 'Preview');
    await waitFor(() => expect(asked('POST /backup/bmr/recover/authenticate')).toBe(1));
    return answer;
  };
  it('does not take the place of a token that was opened meanwhile', async () => {
    const answer = await previewing();
    fireEvent.click(within(rowOf('token-2')).getByRole('button', { name: /^View/ }));
    await waitFor(() => expect(window.location.hash).toContain('tokens.open=token-2'));
    await answer(json(SIGNED_IN));
    expect(window.location.hash).toContain('tokens.open=token-2');
    expect(rowOf('token-7')).toHaveTextContent('In use');
  });
  it('does not take the place of the one that was open already and that the person chose again', async () => {
    const answer = await previewing();
    for (const id of ['token-2', 'token-3']) {
      fireEvent.click(within(rowOf(id)).getByRole('button', { name: /^View/ }));
      await waitFor(() => expect(window.location.hash).toContain(`tokens.open=${id}`));
    }
    await answer(json(SIGNED_IN));
    expect(window.location.hash).toContain('tokens.open=token-3');
  });
});

describe('an answer that would open a token', () => {
  const view = async (id: string) => {
    fireEvent.click(within(rowOf(id)).getByRole('button', { name: /^View/ }));
    await waitFor(() => expect(window.location.hash).toContain(`tokens.open=${id}`));
  };

  it('opens the new token when nothing else was opened', async () => {
    withNewToken();
    await start();
    await createToken();
    expect(window.location.hash).toContain('tokens.open=token-7');
  });

  it('leaves the token open that was opened while another one was made, and says how to reach the new one', async () => {
    withNewToken();
    await start();
    const answer = later('POST /backup/bmr/tokens');
    await screen.findByRole('option', { name: /Nightly/ });
    fireEvent.change(document.getElementById('recovery-bootstrap-snapshot')!, { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
    await view('token-2');
    await answer(json(token(7, { token: SECRET }), 201));
    expect(shown()).toContain('token-7');
    expect(window.location.hash).toContain('tokens.open=token-2');
    expect(screen.getByText(/Recovery token token-7 created. Open it with View/)).toBeInTheDocument();
    await view('token-7');
    expect(document.body.textContent).toContain(SECRET);
  });

  it('leaves the token open that was opened while another one was looked up', async () => {
    await start();
    const answer = later('GET /backup/bmr/tokens/token-50');
    fireEvent.change(document.getElementById('recovery-bootstrap-load-id')!, { target: { value: 'token-50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load' }));
    await view('token-2');
    await answer(json(token(50)));
    expect(shown()).toContain('token-50');
    expect(window.location.hash).toContain('tokens.open=token-2');
  });
});

describe('Create bundle and the bundle that is there', () => {
  it.each([
    ['ready_signed', 'success: This bundle is ready already. It was not built again.'],
    ['legacy_unsigned', 'success: This bundle is ready already. It was not built again.'],
    ['building', 'success: The recovery bundle is being built.'],
  ])('says for one that is %s which of the two it is', async (status, toast) => {
    await start();
    answers['POST /backup/bmr/media'] = () => json({ id: 'm1', tokenId: 'token-1', platform: 'linux', architecture: 'amd64', status });
    fireEvent.click(screen.getByRole('button', { name: 'Create bundle' }));
    await waitFor(() => expect(toasts()).toEqual([toast]));
  });
});

describe('a page and a number of a filtered list', () => {
  const mixed = (from: number, to: number) => many(from, to).map((row, i) => (i % 4 === 0 ? { ...row, status: 'revoked' } : row));
  const REVOKED = encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'revoked' }] });

  it('reads on until the named page of the filtered rows is filled', async () => {
    window.location.hash = `#recovery-bootstrap&tokens.page=2&tokens.size=25&tokens.filters=${encodeURIComponent(REVOKED)}`;
    answers[FIRST] = page(mixed(1, 100), 300);
    answers['GET /backup/bmr/tokens?limit=100&offset=100'] = page(mixed(101, 200), 300);
    await start();
    await waitFor(() => expect(shown()).toHaveLength(25));
    expect(shown()[0]).toBe('token-101');
    expect(window.location.hash).toContain('tokens.page=2');
    // Page two is filled: the rest stays where it is.
    expect(asked('GET /backup/bmr/tokens?limit=100&offset=200')).toBe(0);
  });

  it('gives the number of filtered rows, and says that it counts the loaded ones while some are missing', async () => {
    answers[FIRST] = page(mixed(1, 100), 101);
    answers['GET /backup/bmr/tokens?limit=100&offset=100'] = page([token(101)], 101);
    await start();
    fireEvent.change(search(), { target: { value: 'token-10' } });
    await waitFor(() => expect(range()).toHaveTextContent('1–2 of 2'));
    expect(screen.getByTestId('recovery-tokens-range-note')).toHaveTextContent('count only the loaded tokens');
    fireEvent.click(screen.getByRole('button', { name: 'Load more tokens' }));
    await waitFor(() => expect(range()).toHaveTextContent('1–3 of 3'));
    expect(screen.queryByTestId('recovery-tokens-range-note')).toBeNull();
  });
});
