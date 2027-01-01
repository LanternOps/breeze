import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), showToast: vi.fn(), scope: 'partner' }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: mocks.fetchWithAuth,
  handleSessionExpired: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (state: unknown) => unknown) => selector({ user: { id: 'u-me', permissions: [{ resource: '*', action: '*' }] } }), { getState: () => ({ user: { id: 'u-me' } }) }),
}));
vi.mock('@/lib/authScope', () => ({ getJwtClaims: () => ({ scope: mocks.scope, orgId: null, partnerId: 'p1' }), useJwtClaims: () => ({ status: 'resolved', claims: { scope: mocks.scope, orgId: null, partnerId: 'p1' } }) }));
vi.mock('@/components/shared/Toast', () => ({ showToast: mocks.showToast }));

import AccessReviewPage from './AccessReviewPage';
import { leavingAsks } from '@/__tests__/leavingAsks';

const USERS = [
  { id: 'u-me', name: 'Me Admin', email: 'me@example.test' },
  { id: 'u-a', name: 'Ada Admin', email: 'ada@example.test' },
  { id: 'u-b', name: 'Ben Admin', email: 'ben@example.test' }
];
const REVIEW = { id: 'rev-1', name: 'Q4 Review', status: 'in_progress', createdAt: '2026-10-01T00:00:00Z' };
const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;

let answers: Record<string, () => Response>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.scope = 'partner';
  answers = {
    'GET /access-reviews': () => json({ data: [REVIEW] }),
    'GET /users': () => json({ users: USERS }),
    'GET /access-reviews/rev-1': () => json({ ...REVIEW, items: [{ id: 'i1', userId: 'u-a', userName: 'Ada Admin', userEmail: 'ada@example.test', roleId: 'r', roleName: 'Admin', decision: 'approved' }] }),
    'POST /access-reviews': () => json({ id: 'rev-2' }, 201),
    'POST /access-reviews/rev-2/notify': () => json({ emailed: true })
  };
  mocks.fetchWithAuth.mockImplementation(async (url: string, init?: RequestInit) => {
    const answer = answers[`${init?.method ?? 'GET'} ${url}`];
    if (!answer) throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`);
    return answer();
  });
});

const posted = (url: string) => mocks.fetchWithAuth.mock.calls.filter(([u, init]) => u === url && init?.method === 'POST');

async function openReviewerStep() {
  render(<AccessReviewPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'New Review' }));
  fireEvent.change(screen.getByLabelText('Review Name'), { target: { value: 'Q1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  return screen.findByRole('radiogroup', { name: 'Reviewer' });
}

async function create() {
  fireEvent.click(screen.getByRole('button', { name: 'Next' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Create Review' }));
}

describe('creating an access review', () => {
  it('offers one reviewer, shows that you are the default, and lists you once', async () => {
    const group = await openReviewerStep();
    expect(within(group).getAllByRole('radio')).toHaveLength(3);
    expect(within(group).getByRole('radio', { name: 'You (default)' })).toBeChecked();
    expect(within(group).queryByText('Me Admin')).toBeNull();
    fireEvent.click(within(group).getByRole('radio', { name: /Ada Admin/ }));
    fireEvent.click(within(group).getByRole('radio', { name: /Ben Admin/ }));
    expect(within(group).getByRole('radio', { name: /Ada Admin/ })).not.toBeChecked();

    await create();
    await waitFor(() => expect(posted('/access-reviews')).toHaveLength(1));
    expect(JSON.parse(posted('/access-reviews')[0][1].body)).toEqual({ name: 'Q1', description: '', reviewerId: 'u-b' });
    await waitFor(() => expect(posted('/access-reviews/rev-2/notify')).toHaveLength(1));
  });

  it('asks when the page is left with a review that is not created, and not any more while the list is read again', async () => {
    await openReviewerStep();
    expect(leavingAsks()).toBe(true);
    let list = () => {};
    await create();
    answers['GET /access-reviews'] = () => new Promise<Response>((done) => { list = () => done(json({ data: [REVIEW] })); }) as unknown as Response;
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith({ type: 'success', message: 'Access review created' }));
    expect(leavingAsks()).toBe(false);
    // The page takes the next review meanwhile.
    fireEvent.click(screen.getByRole('button', { name: 'New Review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Review Name')).toBeNull();
    await act(async () => list());
  });

  it('sends no reviewer and no e-mail when you review it yourself', async () => {
    await openReviewerStep();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.queryByRole('checkbox', { name: /email the reviewer/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Create Review' }));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith({ type: 'success', message: 'Access review created' }));
    expect(JSON.parse(posted('/access-reviews')[0][1].body)).not.toHaveProperty('reviewerId');
    expect(posted('/access-reviews/rev-2/notify')).toHaveLength(0);
  });

  it.each([
    ['partner', /everyone on your partner's staff/i],
    ['organization', /everyone in your organization/i]
  ])('says who a review covers for a %s user, and offers no scope to choose', async (scope, sentence) => {
    mocks.scope = scope;
    await openReviewerStep();
    expect(screen.getByTestId('access-review-covers')).toHaveTextContent(sentence);
    expect(screen.queryByLabelText('Scope')).toBeNull();
  });

  it('keeps saying that the reviewer was not told after the window closed', async () => {
    answers['POST /access-reviews/rev-2/notify'] = () => json({ error: 'Not allowed here' }, 403);
    const group = await openReviewerStep();
    fireEvent.click(within(group).getByRole('radio', { name: /Ada Admin/ }));
    await create();
    await waitFor(() => expect(screen.queryByRole('radiogroup')).toBeNull());
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith({
      type: 'error',
      message: 'The review was created, but the reviewer was not told about it.',
      detail: 'Not allowed here',
      duration: 0
    }));
  });
});

describe('completing an access review', () => {
  it('gives the reason from the server when it is refused, and keeps the window open', async () => {
    answers['POST /access-reviews/rev-1/complete'] = () => json({ error: 'Review is already completed' }, 400);
    render(<AccessReviewPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Review' }))[0]!);
    fireEvent.click(await screen.findByRole('button', { name: 'Complete Review' }));
    fireEvent.click(await screen.findByTestId('access-review-complete-confirm'));
    await waitFor(() => expect(mocks.showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Review is already completed' })));
    expect(screen.getByRole('button', { name: 'Complete Review' })).toBeInTheDocument();
  });
});

describe('reading the access reviews', () => {
  it('says that access is missing on a 403 instead of asking to try again', async () => {
    answers['GET /access-reviews'] = () => json({ error: 'forbidden' }, 403);
    render(<AccessReviewPage />);
    expect(await screen.findByTestId('access-reviews-error')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers Retry after a server error', async () => {
    const list = answers['GET /access-reviews']!;
    answers['GET /access-reviews'] = () => json({}, 500);
    render(<AccessReviewPage />);
    const retry = await screen.findByTestId('access-reviews-error-retry');
    answers['GET /access-reviews'] = list;
    fireEvent.click(retry);
    expect(await screen.findAllByText('Q4 Review')).not.toHaveLength(0);
  });
});
