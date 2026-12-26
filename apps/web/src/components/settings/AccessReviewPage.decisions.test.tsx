import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: mocks.fetchWithAuth,
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: { id: 'u-me' } })
}));
vi.mock('@/lib/authScope', () => ({
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'p1' }),
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: 'p1' } })
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));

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
const reason = (name: string) => within(row(name)).getByPlaceholderText('Reason (optional)');
const listReads = () => mocks.fetchWithAuth.mock.calls.filter(([url]) => url === '/access-reviews').length;

async function open(button = 'Review') {
  render(<AccessReviewPage />);
  fireEvent.click(await screen.findByRole('button', { name: button }));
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
    expect(mocks.fetchWithAuth.mock.calls.filter(([url]) => url === '/access-reviews/rev-1')).toHaveLength(1);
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
      within((await screen.findByText(name)).closest('tr')!).getByRole('button', { name: 'Review' }));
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

describe('the permissions of a person', () => {
  it('opens and closes the ones that are cut', async () => {
    items = [person('ada', { permissions: ['a:read', 'b:read', 'c:read', 'd:write', 'e:write'] })];
    await open();
    expect(screen.queryByText('e:write')).toBeNull();
    const more = screen.getByRole('button', { name: '+2 more' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(screen.getByText('d:write')).toBeInTheDocument();
    expect(screen.getByText('e:write')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
    expect(screen.queryByText('e:write')).toBeNull();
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
    // Once in the list, once in the window.
    expect(screen.getAllByText(label)).toHaveLength(2);
  });

  it('says nothing about being late once the review is finished', async () => {
    const done: AccessReview = {
      id: 'r', name: 'Q1', status: 'completed', dueDate: '2020-01-01T00:00:00.000Z',
      createdAt: '2019-12-01T00:00:00Z', completedAt: '2019-12-20T00:00:00Z'
    };
    const { unmount } = render(<AccessReviewList reviews={[done]} />);
    expect(screen.getByText('Jan 1, 2020')).toBeInTheDocument();
    expect(screen.queryByText(/overdue|remaining|due today/i)).toBeNull();
    unmount();

    review = { ...review, status: 'completed', dueDate: done.dueDate, completedAt: done.completedAt };
    render(<AccessReviewPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'View' }))[0]!);
    await screen.findByText('ada@example.test');
    expect(screen.queryByText(/overdue|No deadline/i)).toBeNull();
  });
});
