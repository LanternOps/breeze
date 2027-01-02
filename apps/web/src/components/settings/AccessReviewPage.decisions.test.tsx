import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: mocks.fetchWithAuth,
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (state: unknown) => unknown) => selector({ user: { id: 'u-me', permissions: [{ resource: '*', action: '*' }] } }), { getState: () => ({ user: { id: 'u-me' } }) }),
}));
vi.mock('@/lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'p1' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p1' } })
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

import { showToast } from '@/components/shared/Toast';
import AccessReviewPage from './AccessReviewPage';
import AccessReviewList, { type AccessReview } from './AccessReviewList';

const person = (id: string, extra: Record<string, unknown> = {}) => ({
  id, userId: `u-${id}`, userName: id, userEmail: `${id}@example.test`,
  roleId: 'r', roleName: 'Admin', decision: 'pending', permissions: [], ...extra
});
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

let review: Record<string, unknown>;
let items: Array<Record<string, unknown>>;
let refuse: string | null;

beforeEach(() => {
  vi.clearAllMocks();
  refuse = null;
  review = { id: 'rev-1', name: 'Q4 Review', status: 'pending', createdAt: '2026-10-01T00:00:00Z' };
  items = [person('ada'), person('ben'), person('cy')];
  mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    // Slow enough for the page to draw what it shows while it reads.
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (url === '/users') return json({ users: [] });
    if (init?.method === 'PATCH') {
      const id = url.split('/').pop()!;
      if (refuse === id) return json({ error: 'Not this one' }, 400);
      const body = JSON.parse(init.body as string);
      const saved = { decision: body.decision, notes: body.notes ?? null, reviewedAt: '2026-10-02T00:00:00Z', selfDecided: false };
      items = items.map((item) => (item.id === id ? { ...item, ...saved } : item));
      review = { ...review, status: 'in_progress' };
      return json({ id, ...saved });
    }
    if (url === '/access-reviews') return json({ data: [review] });
    if (url === '/access-reviews/rev-1') return json({ ...review, items });
    throw new Error(`unexpected ${url}`);
  });
});

const row = (name: string) => screen.getByText(`${name}@example.test`).closest('tr') as HTMLElement;
const reviewWindow = () => screen.getByLabelText('Filter').closest<HTMLElement>('[role="dialog"]')!;
const reason = (name: string) => within(row(name)).getByPlaceholderText('Reason (optional)');
const listReads = () => mocks.fetchWithAuth.mock.calls.filter(([url]) => url === '/access-reviews').length;

async function open(button = 'Review') {
  render(<AccessReviewPage />);
  fireEvent.click((await screen.findAllByRole('button', { name: button }))[0]!);
  await screen.findByText('ada@example.test');
}

describe('deciding on one person in an access review', () => {
  it('updates that row and leaves the filter, the selection and the typed reasons of the others', async () => {
    await open();
    fireEvent.change(screen.getByLabelText('Filter'), { target: { value: 'pending' } });
    fireEvent.click(within(row('ben')).getByRole('checkbox'));
    fireEvent.change(reason('ben'), { target: { value: 'Left the team' } });

    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));

    await waitFor(() => expect(screen.queryByText('ada@example.test')).toBeNull());
    await waitFor(() => expect(listReads()).toBe(2));
    await waitFor(() => expect(within(row('ben')).getByRole('button', { name: 'Approve' })).toBeEnabled());
    expect(screen.getByLabelText('Filter')).toHaveValue('pending');
    expect(within(row('ben')).getByRole('checkbox')).toBeChecked();
    expect(reason('ben')).toHaveValue('Left the team');
    expect(screen.getByText('1 of 3 reviewed')).toBeInTheDocument();
    expect(screen.getAllByText('In Progress').length).toBeGreaterThan(1);
    expect(mocks.fetchWithAuth.mock.calls.filter(([url]) => url === '/access-reviews/rev-1')).toHaveLength(2);
  });

  it('takes the decided person out of the selection, so a later bulk decision cannot undo it', async () => {
    await open();
    fireEvent.click(within(row('ada')).getByRole('checkbox'));
    fireEvent.click(within(row('ben')).getByRole('checkbox'));
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(within(row('ada')).getByRole('checkbox')).not.toBeChecked());
    expect(within(row('ben')).getByRole('checkbox')).toBeChecked();
  });

  it('keeps the reasons of the others after a decision for several people', async () => {
    await open();
    fireEvent.change(reason('cy'), { target: { value: 'On leave' } });
    fireEvent.click(within(row('ada')).getByRole('checkbox'));
    fireEvent.click(within(row('ben')).getByRole('checkbox'));
    fireEvent.change(screen.getByPlaceholderText('Reason for bulk action (optional)'), { target: { value: 'Checked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    await waitFor(() => expect(screen.getByText('2 of 3 reviewed')).toBeInTheDocument());
    await waitFor(() => expect(listReads()).toBe(2));
    expect(reason('cy')).toHaveValue('On leave');
    expect(reason('ada')).toHaveValue('Checked');
    expect(within(row('ada')).getByRole('checkbox')).not.toBeChecked();
  });

  it('keeps a refused person selected, with the reason, and still reads the list, when one of several is refused', async () => {
    await open();
    refuse = 'ada';
    for (const name of ['ada', 'ben']) fireEvent.click(within(row(name)).getByRole('checkbox'));
    fireEvent.change(screen.getByPlaceholderText('Reason for bulk action (optional)'), { target: { value: 'Checked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    expect(await screen.findByText('Not this one')).toBeInTheDocument();
    expect(screen.getByText('1 of 3 reviewed')).toBeInTheDocument();
    expect(listReads()).toBe(2);
    expect(within(row('ada')).getByRole('checkbox')).toBeChecked();
    expect(within(row('ben')).getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByPlaceholderText('Reason for bulk action (optional)')).toHaveValue('Checked');
  });

  it('does not clear what was typed in a review opened since', async () => {
    const base = mocks.fetchWithAuth.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') await held;
      if (url === '/access-reviews') return json({ data: [review, { ...review, id: 'rev-2', name: 'Q5 Review' }] });
      if (url === '/access-reviews/rev-2') return json({ ...review, id: 'rev-2', name: 'Q5 Review', items: [person('dee')] });
      return base(url, init);
    });
    render(<AccessReviewPage />);
    const openReview = async (name: string) => fireEvent.click(
      within((await screen.findAllByText(name)).map((cell) => cell.closest('tr')).find(Boolean)!).getByRole('button', { name: 'Review' }));
    await openReview('Q4 Review');
    await screen.findByText('ada@example.test');
    fireEvent.click(within(row('ada')).getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    await openReview('Q5 Review');
    await screen.findByText('dee@example.test');
    fireEvent.click(within(row('dee')).getByRole('checkbox'));
    fireEvent.change(screen.getByPlaceholderText('Reason for bulk action (optional)'), { target: { value: 'Mine' } });
    release();
    await waitFor(() => expect(listReads()).toBe(2));
    expect(within(row('dee')).getByRole('checkbox')).toBeChecked();
    expect(screen.getByPlaceholderText('Reason for bulk action (optional)')).toHaveValue('Mine');
  });

  it('leaves a refused row as it was', async () => {
    await open();
    refuse = 'ada';
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Not this one')).toBeInTheDocument();
    expect(screen.getByText('0 of 3 reviewed')).toBeInTheDocument();
  });
});

describe('what another admin decided meanwhile', () => {
  it('shows after a decision, and leaves the filter, the selection and typed reasons', async () => {
    await open();
    fireEvent.click(within(row('cy')).getByRole('checkbox'));
    fireEvent.change(reason('cy'), { target: { value: 'My words' } });
    // The other admin decides on Ben and on Cy; the server sends the rows in another order.
    items = [items[2]!, items[0]!, items[1]!].map((item) =>
      item.id === 'ada' ? item : { ...item, decision: 'revoked', notes: 'Their words' });
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));

    await waitFor(() => expect(screen.getByText('3 of 3 reviewed')).toBeInTheDocument());
    expect(within(row('ben')).getByText('Revoked')).toBeInTheDocument();
    // Not typed in here: their reason, so that a later decision does not wipe it.
    expect(reason('ben')).toHaveValue('Their words');
    expect(reason('cy')).toHaveValue('My words');
    expect(within(row('cy')).getByRole('checkbox')).toBeChecked();
    expect(screen.getAllByText(/@example\.test$/).map((el) => el.textContent)).toEqual(
      ['ada', 'ben', 'cy'].map((name) => `${name}@example.test`));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Complete Review' })).toBeEnabled());
  });

  it('says so when the rows cannot be read again, and keeps the decision that was saved', async () => {
    await open();
    const base = mocks.fetchWithAuth.getMockImplementation()!;
    mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) =>
      url === '/access-reviews/rev-1' ? json({ error: 'x' }, 500) : base(url, init));
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));
    expect(await within(reviewWindow()).findByRole('alert')).toHaveTextContent(/decision was saved.*may be missing/i);
    expect(within(row('ada')).getByText('Approved')).toBeInTheDocument();
  });
});

describe('a decision for several people', () => {
  it('leaves out ticked people that the filter hides, and keeps them ticked', async () => {
    items = [person('ada'), person('ben', { decision: 'approved' })];
    await open();
    for (const name of ['ada', 'ben']) fireEvent.click(within(row(name)).getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText('Filter'), { target: { value: 'pending' } });
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke selected' }));
    await waitFor(() => expect(screen.getByText('2 of 2 reviewed')).toBeInTheDocument());
    const patched = mocks.fetchWithAuth.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([url]) => url);
    expect(patched).toEqual(['/access-reviews/rev-1/items/ada']);
    fireEvent.change(screen.getByLabelText('Filter'), { target: { value: 'all' } });
    expect(within(row('ben')).getByRole('checkbox')).toBeChecked();
    expect(within(row('ben')).getByText('Approved')).toBeInTheDocument();
  });
});

describe('a refused decision', () => {
  it.each(['one person', 'several'])('is shown in the window, not on the page behind it: %s', async (kind) => {
    await open();
    refuse = 'ada';
    if (kind === 'several') {
      fireEvent.click(within(row('ada')).getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }));
    } else {
      fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));
    }
    expect(await within(reviewWindow()).findByRole('alert')).toHaveTextContent('Not this one');
    expect(screen.getAllByText('Not this one')).toHaveLength(1);
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    expect(screen.queryByText('Not this one')).toBeNull();
  });
});

describe('a window that is closed while an answer is awaited', () => {
  const second = { id: 'rev-2', name: 'Q5 Review', status: 'pending', createdAt: '2026-10-01T00:00:00Z' };
  const view = (name: string) =>
    fireEvent.click(within(screen.getAllByText(name)[0]!.closest('tr')!).getByRole('button', { name: 'Review' }));
  const close = () => fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
  /** Answers for `held` (method and address) wait for release(). */
  const hold = (held: string, rev2: () => Response = () => json({ ...second, items: [person('dee')] })) => {
    const base = mocks.fetchWithAuth.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      const before = url === '/access-reviews/rev-1' && !init?.method ? await base(url, init) : null;
      if (`${init?.method ?? 'GET'} ${url}` === held) await gate;
      if (url === '/access-reviews') return json({ data: [review, second] });
      if (url === '/access-reviews/rev-2') return rev2();
      if (url.endsWith('/complete')) return json({ success: true });
      return before ?? base(url, init);
    });
    return () => release();
  };

  it('does not open by itself when its details arrive late', async () => {
    const release = hold('GET /access-reviews/rev-1');
    render(<AccessReviewPage />);
    await screen.findAllByText('Q4 Review');
    view('Q4 Review');
    await waitFor(() => expect(mocks.fetchWithAuth.mock.calls.some(([url]) => url === '/access-reviews/rev-1')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: /(create|new).*review/i }));
    release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.queryByText('ada@example.test')).toBeNull();
  });

  it('leaves the review opened after it alone when the first one is completed', async () => {
    items = [person('ada', { decision: 'approved' })];
    const release = hold('POST /access-reviews/rev-1/complete');
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Complete Review' }));
    fireEvent.click(await screen.findByTestId('access-review-complete-confirm'));
    close();
    view('Q5 Review');
    await screen.findByText('dee@example.test');
    release();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' })));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.getByText('dee@example.test')).toBeInTheDocument();
  });

  it('keeps the reason why another review did not open', async () => {
    const release = hold('PATCH /access-reviews/rev-1/items/ada', () => json({ error: 'x' }, 500));
    await open();
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));
    close();
    view('Q5 Review');
    await screen.findByText('Failed to fetch review details');
    const before = listReads();
    release();
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.getByText('Failed to fetch review details')).toBeInTheDocument();
  });

  it('shows the saved decision when the same review is opened again meanwhile', async () => {
    await open();
    const releaseDetail = hold('GET /access-reviews/rev-1');
    const releasePatch = hold('PATCH /access-reviews/rev-1/items/ada');
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));
    close();
    view('Q4 Review');
    await new Promise((resolve) => setTimeout(resolve, 40));
    const before = listReads();
    releasePatch();
    await new Promise((resolve) => setTimeout(resolve, 40));
    releaseDetail();
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));
    await waitFor(() => expect(within(row('ada')).getByText('Approved')).toBeInTheDocument());
  });
});

describe('late answers', () => {
  it('of a refused decision go into a toast that names the review once its window is closed', async () => {
    await open();
    refuse = 'ada';
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Approve' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', detail: 'Q4 Review: Not this one' })));
    expect(screen.queryByText('Not this one')).toBeNull();
  });

  it('with the details of one review do not replace the one opened after it', async () => {
    const base = mocks.fetchWithAuth.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/access-reviews') return json({ data: [review, { ...review, id: 'rev-2', name: 'Q5 Review' }] });
      if (url === '/access-reviews/rev-2') return json({ ...review, id: 'rev-2', name: 'Q5 Review', items: [person('dee')] });
      if (url === '/access-reviews/rev-1') await held;
      return base(url, init);
    });
    render(<AccessReviewPage />);
    for (const name of ['Q4 Review', 'Q5 Review']) {
      fireEvent.click(within((await screen.findAllByText(name)).map((cell) => cell.closest('tr')).find(Boolean)!).getByRole('button', { name: 'Review' }));
    }
    await screen.findByText('dee@example.test');
    release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.getByText('dee@example.test')).toBeInTheDocument();
    expect(screen.queryByText('ada@example.test')).toBeNull();
  });
});

describe('the permissions of a person', () => {
  it('opens and closes the ones that are cut', async () => {
    items = [person('ada', { permissions: ['a:read', 'b:read', 'c:read', 'd:write', 'e:write'] })];
    await open();
    expect(screen.queryByText('e: Write')).toBeNull();
    const more = screen.getByRole('button', { name: '+2 more' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(screen.getByText('d: Write')).toBeInTheDocument();
    expect(screen.getByText('e: Write')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.queryByText('e: Write')).toBeNull();
  });
});

describe('the due date of an access review', () => {
  const zone = process.env.TZ;
  afterEach(() => { vi.useRealTimers(); process.env.TZ = zone; });
  const due = '2026-10-20T00:00:00.000Z';

  it.each([
    ['America/Los_Angeles', '2026-10-20T03:00:00Z', '1 day remaining'], // 19 Oct, 20:00
    ['America/Los_Angeles', '2026-10-20T16:00:00Z', 'Due today'],
    ['America/Los_Angeles', '2026-10-21T05:00:00Z', 'Due today'], // 20 Oct, 22:00
    ['America/Los_Angeles', '2026-10-21T16:00:00Z', '1 day overdue'],
    ['Pacific/Auckland', '2026-10-19T19:00:00Z', 'Due today'], // 20 Oct, 08:00
    ['Pacific/Auckland', '2026-10-20T19:00:00Z', '1 day overdue'], // 21 Oct, 08:00
  ])('counts calendar days in %s at %s: %s', async (tz, now, label) => {
    process.env.TZ = tz;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    review = { ...review, dueDate: due };
    await open();
    expect(within(screen.getByTestId('access-reviews-table')).getByText(label)).toBeInTheDocument();
    expect(within(reviewWindow()).getByText(label)).toBeInTheDocument();
  });

  it.each([
    ['America/Los_Angeles', 'Dec 19, 2019'],
    ['Pacific/Auckland', 'Dec 20, 2019'],
  ])('the day a review was completed is the day in %s; its due date stays a calendar day', async (tz, day) => {
    process.env.TZ = tz;
    review = { ...review, status: 'completed', dueDate: '2020-01-01T00:00:00.000Z', completedAt: '2019-12-20T04:00:00Z' };
    render(<AccessReviewPage />);
    const history = (await screen.findByRole('columnheader', { name: 'Completed' })).closest('table')!;
    expect(await within(history).findByText(day)).toBeInTheDocument();
    expect(within(history).getByText('Jan 1, 2020')).toBeInTheDocument();
  });

  it('says nothing about being late once the review is finished', async () => {
    const done: AccessReview = {
      id: 'r', name: 'Q1', status: 'completed', dueDate: '2020-01-01T00:00:00.000Z',
      createdAt: '2019-12-01T00:00:00Z', completedAt: '2019-12-20T00:00:00Z'
    };
    const { unmount } = render(<AccessReviewList reviews={[done]} />);
    expect(within(screen.getByTestId('access-reviews-table')).getByText('Jan 1, 2020')).toBeInTheDocument();
    expect(screen.queryByText(/overdue|remaining|due today/i)).toBeNull();
    unmount();

    review = { ...review, status: 'completed', dueDate: done.dueDate, completedAt: done.completedAt };
    render(<AccessReviewPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'View' }))[0]!);
    await screen.findByText('ada@example.test');
    expect(screen.queryByText(/overdue|No deadline/i)).toBeNull();
  });
});
