import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ permissions: [{ resource: '*', action: '*' }] }));
vi.mock('@/stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((selector: (state: unknown) => unknown) => selector({ user: { id: 'u-me', permissions: auth.permissions } }), { getState: () => ({ user: { id: 'u-me' } }) }),
}));

import AccessReviewList, { type AccessReview } from './AccessReviewList';

const review = (id: string, extra: Partial<AccessReview> = {}): AccessReview => ({
  id, name: `Review ${id}`, status: 'pending', createdAt: '2026-10-01T12:00:00.000Z', ...extra,
});
const REVIEWS = [
  review('b', { reviewerId: 'u-1', reviewerName: 'Sam Example', dueDate: '2026-10-20T00:00:00.000Z' }),
  review('a', { status: 'completed', completedAt: '2026-10-05T12:00:00.000Z' }),
  review('c', { status: 'completed', completedAt: '2026-10-09T12:00:00.000Z' }),
];
const table = (id = 'access-reviews') => within(screen.getByTestId(`${id}-table`));
const names = (id = 'access-reviews') => table(id).getAllByText(/^Review [a-z]$/).map((name) => name.textContent);

beforeEach(() => {
  window.location.hash = '';
  window.localStorage.clear();
  auth.permissions = [{ resource: '*', action: '*' }];
});

describe('AccessReviewList', () => {
  it('shows the picked calendar day regardless of browser timezone', () => {
    render(<AccessReviewList reviews={REVIEWS} />);
    expect(table().getByText('Oct 20, 2026')).toBeInTheDocument();
  });

  it('sorts by name, and keeps the order and the status filter in the address', async () => {
    render(<AccessReviewList reviews={REVIEWS} />);
    fireEvent.click(screen.getByTestId('access-reviews-table-sort-name'));
    await waitFor(() => expect(names()).toEqual(['Review a', 'Review b', 'Review c']));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'pending' } });
    await waitFor(() => expect(names()).toEqual(['Review b']));
    expect(window.location.hash).toContain('sort=name');
    expect(window.location.hash).toContain('class=pending');
  });

  it('leads from the reviewer to the user, for somebody who may read users', () => {
    const view = render(<AccessReviewList reviews={REVIEWS} />);
    expect(table().getByRole('link', { name: 'Sam Example' })).toHaveAttribute('href', '/settings/users#u-1');
    view.unmount();
    auth.permissions = [];
    render(<AccessReviewList reviews={REVIEWS} />);
    expect(table().queryByRole('link', { name: 'Sam Example' })).toBeNull();
    expect(table().getByText('Sam Example')).toBeInTheDocument();
  });

  it('shows the history with the newest completion first, and makes the report of the review asked for', async () => {
    const onReport = vi.fn();
    render(<AccessReviewList reviews={REVIEWS.slice(1)} history={{ onReport, reporting: false }} />);
    expect(names('access-review-history')).toEqual(['Review c', 'Review a']);
    fireEvent.click(within(screen.getByTestId('access-review-history-table-row-a')).getByRole('button', { name: 'Actions for Review a' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Report' }));
    await waitFor(() => expect(onReport).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' })));
  });

  it('does not move the history when the list above it is sorted', async () => {
    render(<><AccessReviewList reviews={REVIEWS} /><AccessReviewList reviews={REVIEWS.slice(1)} history={{ onReport: vi.fn(), reporting: false }} /></>);
    fireEvent.click(screen.getByTestId('access-reviews-table-sort-name'));
    await waitFor(() => expect(names()).toEqual(['Review a', 'Review b', 'Review c']));
    expect(names('access-review-history')).toEqual(['Review c', 'Review a']);
  });

  it.each(['toString', 'constructor'])('shows all reviews for the status "%s" in the address, which does not exist', (cls) => {
    window.location.hash = `#class=${cls}`;
    render(<AccessReviewList reviews={REVIEWS} />);
    expect(screen.getByLabelText('Status')).toHaveValue('all');
    expect(names()).toHaveLength(REVIEWS.length);
  });

  it('shows a status that is the name of something else as it is', () => {
    render(<AccessReviewList reviews={[review('x', { status: 'constructor' as AccessReview['status'] })]} />);
    expect(table().getByText('constructor')).toBeInTheDocument();
  });
});
