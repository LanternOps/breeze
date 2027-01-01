import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import UserList, { type User } from './UserList';
import { inTable, menuItem, shownIds } from './settingsListTestKit';

const scrollWithinNearest = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

const person = (id: string, name: string, more: Partial<User> = {}): User => ({
  id, name, email: `${name.toLowerCase().replace(' ', '.')}@example.com`, role: 'Technician', status: 'active', lastLogin: 'Never', ...more,
});
const many = (count: number) => Array.from({ length: count }, (_, i) => person(`u${i}`, `Person ${String(i).padStart(3, '0')}`));
const sort = (column: string) => fireEvent.click(screen.getByTestId(`users-table-sort-${column}`));

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/settings/users');
  useAuthStore.setState({ user: { id: 'me' } as never, preferencesUnread: false });
  scrollWithinNearest.mockClear();
});

describe('the list of users', () => {
  it('keeps search, order and page in the address, and a copied link opens the same rows', () => {
    const first = render(<UserList users={many(120)} />);
    sort('name');
    sort('name');
    fireEvent.click(screen.getByTestId('users-pager-next'));
    expect(shownIds('users')[0]).toBe('u69');
    expect(window.location.hash).toContain('users.sort=name.desc');
    expect(window.location.hash).toContain('users.page=2');
    first.unmount();
    render(<UserList users={many(120)} />);
    expect(shownIds('users')[0]).toBe('u69');
  });

  it('a search finds name, email and role, and Clear filters brings everybody back', () => {
    render(<UserList users={[person('a', 'Ada', { role: 'Owner' }), person('b', 'Bo', { email: 'x@else.example' }), person('c', 'Cy')]} />);
    const search = (value: string) => fireEvent.change(screen.getByTestId('user-search'), { target: { value } });
    search('owner');
    expect(shownIds('users')).toEqual(['a']);
    search('ELSE');
    expect(shownIds('users')).toEqual(['b']);
    search('nobody like this');
    expect(screen.getByTestId('users-state-no-match')).toHaveTextContent('users');
    fireEvent.click(screen.getByTestId('users-state-clear-filters'));
    expect(shownIds('users')).toEqual(['a', 'b', 'c']);
    expect(screen.getByTestId('user-search')).toHaveValue('');
  });

  it('shows on a phone who it is, the state, the last sign-in and the actions', () => {
    const onEdit = vi.fn();
    const ada = person('a', 'Ada', { lastLogin: '9/2/2026', status: 'disabled' });
    render(<UserList users={[ada]} onEdit={onEdit} onRemove={() => {}} />);
    const card = screen.getByTestId('users-cards-card-a');
    for (const text of ['Ada', 'ada@example.com', 'Technician', 'Disabled', '9/2/2026']) expect(card).toHaveTextContent(text);
    fireEvent.click(within(card).getByTestId('user-edit-a'));
    expect(onEdit).toHaveBeenCalledWith(ada);
    expect(within(card).getByRole('button', { name: 'Actions for Ada' })).toBeInTheDocument();
  });

  it('has one button beside the menu; the mobile devices stay a link', () => {
    const noop = () => {};
    render(<UserList users={[person('a', 'Ada', { mfaProtected: true })]} onEdit={noop} onRemove={noop} onResetMfa={noop} onMoveToOrg={noop} />);
    expect(within(inTable('users').getByTestId('users-table-row-a')).getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Edit', 'Actions for Ada']);
    expect(menuItem('user-menu-a', 'user-mobile-devices-a')).toHaveAttribute('href', '/admin/users/a/devices');
    expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('data-testid'))).toEqual(['user-mobile-devices-a', 'user-reset-mfa-a', 'user-move-to-org-a', 'user-remove-a']);
  });

  it('shows the new state of a row and keeps page, order and search when the users are read again', () => {
    const users = many(120);
    const { rerender } = render(<UserList users={users} />);
    sort('name');
    fireEvent.click(screen.getByTestId('users-pager-next'));
    rerender(<UserList users={users.map((user) => (user.id === 'u50' ? { ...user, role: 'Owner' } : user))} />);
    expect(shownIds('users')[0]).toBe('u50');
    expect(screen.getByTestId('users-table-row-u50')).toHaveTextContent('Owner');
  });
});

describe('a link to one user', () => {
  it('opens the page with the user, marks the row and the card, and keeps who it names in the address', async () => {
    window.history.replaceState(null, '', '/settings/users#u77');
    render(<UserList users={many(120)} highlightedUserId="u77" />);
    await waitFor(() => expect(shownIds('users')).toContain('u77'));
    expect(screen.getAllByText('Person 077').map((name) => name.getAttribute('aria-current'))).toEqual(['true', 'true']);
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toMatch(/^#u77&/);
    expect(window.location.hash).toContain('users.page=2');
  });

  it('a link that is followed later keeps the page size the person chose', async () => {
    const page = (linked: string | null) => <UserList users={many(120)} highlightedUserId={linked} />;
    const view = render(page(null));
    fireEvent.change(screen.getByTestId('users-pager-size'), { target: { value: '25' } });
    expect(shownIds('users')).toHaveLength(25);
    window.history.replaceState(null, '', '/settings/users#u30');
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    view.rerender(page('u30'));
    await waitFor(() => expect(shownIds('users')).toContain('u30'));
    expect(shownIds('users')).toHaveLength(25);
    expect(window.location.hash).toContain('users.size=25');
  });

  it('finds the page in the order the person chose', async () => {
    window.history.replaceState(null, '', '/settings/users#u5&users.sort=name.desc');
    render(<UserList users={many(120)} highlightedUserId="u5" />);
    await waitFor(() => expect(shownIds('users')).toContain('u5'));
    expect(window.location.hash).toContain('users.page=3');
  });
});
