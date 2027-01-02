import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import { i18n } from '@/lib/i18n';
import UserList, { type User } from './UserList';
import { openMenu, shownIds } from './settingsListTestKit';

const opens = vi.hoisted(() => ({ org: true, site: true }));
vi.mock('@/hooks/useOpensRecords', () => ({ useOpensRecords: () => opens }));
const scrollWithinNearest = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({
  ...(await orig<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: ReactNode }) => table,
}));

const base: User = {
  id: 'user-1',
  name: 'Pat Example',
  email: 'pat@example.com',
  role: 'Technician',
  status: 'active',
  lastLogin: 'Never',
};

function renderRow(user: User) {
  const view = render(<UserList users={[user]} currentUserId="admin-1" onResetMfa={() => {}} />);
  openMenu('user-menu-user-1');
  return view;
}
afterEach(() => window.history.replaceState(null, '', '/'));

// RMM-QA-166 (D11): the Reset MFA action must key on `mfaProtected` — mfa_enabled
// OR a live passkey — not on `mfaEnabled` alone. A passkey-only leftover has
// mfa_enabled = false yet is still second-factor protected, and the admin must be
// able to reset it from the users list.
describe('UserList — Reset MFA visibility (RMM-QA-166)', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => cleanup());

  it('W-1: shows Reset MFA for a passkey-only user (mfaEnabled=false, mfaProtected=true)', () => {
    renderRow({ ...base, mfaEnabled: false, mfaProtected: true });
    expect(screen.getByRole('menuitem', { name: 'Reset MFA' })).toBeInTheDocument();
  });

  it('W-2: hides Reset MFA when mfaProtected=false even if a stale mfaEnabled=true is sent', () => {
    renderRow({ ...base, mfaEnabled: true, mfaProtected: false });
    expect(screen.queryByRole('menuitem', { name: 'Reset MFA' })).toBeNull();
  });

  it('W-3: falls back to mfaEnabled when the payload has no mfaProtected (legacy API)', () => {
    renderRow({ ...base, mfaEnabled: true });
    expect(screen.getByRole('menuitem', { name: 'Reset MFA' })).toBeInTheDocument();
    cleanup();
    renderRow({ ...base, mfaEnabled: false });
    expect(screen.queryByRole('menuitem', { name: 'Reset MFA' })).toBeNull();
  });

  it('W-3b: hides Reset MFA for a user with no factors at all (no mfaEnabled, no mfaProtected)', () => {
    renderRow(base);
    expect(screen.queryByRole('menuitem', { name: 'Reset MFA' })).toBeNull();
  });
});

// #5690 — Admin → Users MFA status column: enrolled / pending (with deadline
// date) / overdue / not required.
describe('UserList — MFA status column (#5690)', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => cleanup());

  it('shows Enrolled for a user with an established factor', () => {
    renderRow({ ...base, mfaStatus: 'enrolled' });
    expect(screen.getByText('Enrolled')).toBeInTheDocument();
  });

  it('shows Overdue for a user whose grace window has lapsed', () => {
    renderRow({ ...base, mfaStatus: 'overdue' });
    expect(screen.getByText('Overdue')).toBeInTheDocument();
  });

  it('shows Not required for a user with no MFA requirement', () => {
    renderRow({ ...base, mfaStatus: 'not_required' });
    expect(screen.getByText('Not required')).toBeInTheDocument();
  });

  it('shows Pending with the formatted deadline date when a grace window is active', () => {
    renderRow({ ...base, mfaStatus: 'pending', mfaEnrollmentDeadline: '2026-11-15T00:00:00.000Z' });
    const expectedDate = new Date('2026-11-15T00:00:00.000Z').toLocaleDateString();
    expect(screen.getByText(`Pending — enroll by ${expectedDate}`)).toBeInTheDocument();
  });

  it('renders no MFA status cell content for a legacy payload with no mfaStatus field', () => {
    renderRow(base);
    expect(screen.queryByText('Enrolled')).toBeNull();
    expect(screen.queryByText('Pending')).toBeNull();
    expect(screen.queryByText('Overdue')).toBeNull();
    expect(screen.queryByText('Not required')).toBeNull();
  });
});

describe('UserList — whose users these are', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => cleanup());

  it.each([
    ['partner', 'Partner staff', 'Users of a customer are not listed here.'],
    ['organization', 'Organization users', 'sign in for this organization'],
    [undefined, 'Users', 'Manage access and roles.'],
  ] as const)('owner %s is named in the heading', (owner, title, text) => {
    const { container } = render(<UserList users={[base]} owner={owner} />);
    expect(screen.getByTestId('user-list-title').textContent?.trim()).toBe(title);
    expect(container).toHaveTextContent(text);
    expect(container).not.toHaveTextContent('your organization');
  });
});

// #12683 — the list is shared with the organization record, where each action has its own grant.
describe('UserList — actions follow their handlers', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => cleanup());

  const invited: User = { ...base, status: 'invited', mfaProtected: true };

  it('offers none without a handler', () => {
    render(<UserList users={[invited]} linkDevices={false} />);
    expect(screen.queryByTestId('user-menu-user-1')).toBeNull();
    for (const id of ['user-list-invite', 'user-edit-user-1', 'user-remove-user-1', 'user-reset-mfa-user-1', 'user-resend-invite-user-1']) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
  });

  it('offers each one with its handler', () => {
    const noop = () => {};
    render(<UserList users={[invited]} onInvite={noop} onEdit={noop} onRemove={noop} onResetMfa={noop} onResendInvite={noop} />);
    openMenu('user-menu-user-1');
    for (const id of ['user-list-invite', 'user-edit-user-1', 'user-remove-user-1', 'user-reset-mfa-user-1', 'user-resend-invite-user-1']) {
      expect(screen.getByTestId(id), id).toBeInTheDocument();
    }
  });
});

describe('UserList — last login', () => {
  it('says "never" in the language on screen, also when the rows were read before its words were there', () => {
    i18n.addResource('en', 'settings', 'usersPage.never', 'Not once');
    render(<UserList users={[{ ...base, lastLogin: 'Never', lastLoginAt: null }]} />);
    expect(screen.getByText('Not once')).toBeInTheDocument();
    expect(screen.queryByText('Never')).toBeNull();
    i18n.addResource('en', 'settings', 'usersPage.never', 'Never');
  });
});

describe('UserList — mail address', () => {
  it('breaks only where it cannot stand on one line, never to make the column narrow', () => {
    render(<UserList users={[base]} />);
    const mail = screen.getByText('pat@example.com');
    expect(mail).toHaveClass('block', 'min-w-48', 'break-words');
    expect(mail).not.toHaveClass('break-all');
  });
});

describe('UserList — site access column', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => cleanup());

  it('is there only when the rows carry a site reach', () => {
    render(<UserList users={[base]} />);
    expect(screen.queryByText('Site access')).toBeNull();
  });

  it.each([
    [null, 'All sites'],
    [['s1'], '1 site'],
    [['s1', 's2'], '2 sites'],
    [[], '0 sites'],
  ])('%j reads "%s"', (siteIds, text) => {
    render(<UserList users={[{ ...base, siteIds }]} />);
    expect(screen.getByText('Site access')).toBeInTheDocument();
    expect(screen.getByTestId('user-sites-user-1')).toHaveTextContent(text);
  });
});

describe('UserList — order', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => cleanup());

  const people: User[] = [
    { ...base, id: 'u-4', name: 'Zoe', email: 'zoe@example.com' },
    { ...base, id: 'u-3', name: 'Ada', email: 'b@example.com' },
    { ...base, id: 'u-2', name: 'Ada', email: 'a@example.com' },
    { ...base, id: 'u-1', name: 'Ada', email: 'a@example.com' },
  ];
  const rows = () => shownIds('users');
  const sorted = ['u-1', 'u-2', 'u-3', 'u-4'];

  it('is by name, then email, then id, whatever order the answer has', () => {
    const { unmount } = render(<UserList users={people} />);
    expect(rows()).toEqual(sorted);
    unmount();
    render(<UserList users={[...people].reverse()} />);
    expect(rows()).toEqual(sorted);
  });
});

describe('UserList — move to an organization (#12683)', () => {
  it('is offered on a colleague where the page allows it, and never on oneself', () => {
    const list = (currentUserId: string, onMoveToOrg?: () => void) => (
      <UserList users={[base]} currentUserId={currentUserId} onMoveToOrg={onMoveToOrg} />
    );
    const { rerender } = render(list('admin-1', () => {}));
    openMenu('user-menu-user-1');
    expect(screen.getByTestId('user-move-to-org-user-1')).toHaveTextContent('Move to organization…');
    rerender(list('user-1', () => {}));
    expect(screen.queryByTestId('user-menu-user-1')).toBeNull();
    expect(screen.queryByTestId('user-move-to-org-user-1')).toBeNull();
    rerender(list('admin-1'));
    openMenu('user-menu-user-1');
    expect(screen.getByTestId('user-mobile-devices-user-1')).toBeInTheDocument();
    expect(screen.queryByTestId('user-move-to-org-user-1')).toBeNull();
  });
});

// The API reports whether the mail of an open invitation went out.
describe('UserList — invitation mail', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  afterEach(() => cleanup());
  const invited = (inviteMail: User['inviteMail']) => renderRow({ ...base, status: 'invited', inviteMail });

  it('says beside the status that the mail did not go out, and what to do', () => {
    invited('not_sent');
    const chip = screen.getByTestId('user-invite-mail-user-1');
    expect(chip).toHaveTextContent('Email not sent');
    expect(chip).toHaveAttribute('title', expect.stringContaining('Resend the invite'));
  });

  it('says that it is still on its way', () => {
    invited('pending');
    expect(screen.getByTestId('user-invite-mail-user-1')).toHaveTextContent('Sending email');
  });

  it.each([['sent'], [null], [undefined]] as const)('says nothing for %s', (state) => {
    invited(state);
    expect(screen.queryByTestId('user-invite-mail-user-1')).toBeNull();
  });
});

describe('UserList — resend invite', () => {
  it('sends one invitation for two quick presses, for each user, and can send again after the answer', async () => {
    const answers: Array<() => void> = [];
    const onResendInvite = vi.fn(() => new Promise<void>((resolve) => { answers.push(resolve); }));
    render(<UserList users={[{ ...base, status: 'invited' }, { ...base, id: 'user-2', name: 'Kim Example', status: 'invited' }]} onResendInvite={onResendInvite} />);
    const press = (id: string) => {
      openMenu(`user-menu-${id}`);
      fireEvent.click(screen.getByTestId(`user-resend-invite-${id}`));
    };
    press('user-1');
    press('user-1');
    expect(onResendInvite).toHaveBeenCalledTimes(1);
    openMenu('user-menu-user-1');
    expect(screen.getByTestId('user-resend-invite-user-1')).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByTestId('user-menu-user-1'));
    press('user-2');
    expect(onResendInvite).toHaveBeenCalledTimes(2);

    await act(async () => answers.forEach((answer) => answer()));
    press('user-1');
    expect(onResendInvite).toHaveBeenCalledTimes(3);
  });
});

// #15009 — every column sorts over all users, and a long list has pages.
describe('UserList — sorting and pages', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('en');
  });
  beforeEach(() => {
    opens.org = true;
    scrollWithinNearest.mockClear();
  });
  afterEach(() => cleanup());

  const shown = () => shownIds('users');
  const sortBy = (key: string) => fireEvent.click(screen.getByTestId(`users-table-sort-${key}`));
  const many = (count: number): User[] =>
    Array.from({ length: count }, (_, i) => ({ ...base, id: `u${i}`, name: `Person ${String(i).padStart(3, '0')}`, email: `p${i}@example.com` }));

  it('sorts by every column that has an order', () => {
    render(<UserList
      organizations={[{ id: 'o1', name: 'Acme' }]}
      users={[
        { ...base, id: 'a', name: 'Ada', email: 'z@example.com', role: 'Owner', status: 'invited', orgAccess: 'all', mfaStatus: 'enrolled', lastLogin: '9/2/2026', lastLoginAt: '2026-09-02T00:00:00.000Z' },
        { ...base, id: 'b', name: 'Bo', email: 'y@example.com', role: 'Technician', status: 'active', orgAccess: 'none', mfaStatus: 'overdue', lastLogin: 'Never', lastLoginAt: null },
        { ...base, id: 'c', name: 'Cy', email: 'x@example.com', role: 'Billing', status: 'disabled', orgAccess: 'selected', orgIds: ['o1'], mfaStatus: 'not_required', lastLogin: '10/1/2025', lastLoginAt: '2025-10-01T00:00:00.000Z' },
      ]}
    />);
    sortBy('name');
    sortBy('name');
    expect(shown()).toEqual(['c', 'b', 'a']);
    sortBy('email');
    expect(shown()).toEqual(['c', 'b', 'a']);
    sortBy('role');
    expect(shown()).toEqual(['c', 'a', 'b']);
    // None, one organization, every organization.
    sortBy('orgs');
    expect(shown()).toEqual(['b', 'c', 'a']);
    // By the word in the column: Active, Disabled, Invited.
    sortBy('status');
    expect(shown()).toEqual(['b', 'c', 'a']);
    // What needs attention first.
    sortBy('mfa');
    expect(shown()).toEqual(['b', 'c', 'a']);
    // By the time, not by the text; who never signed in stands last.
    sortBy('lastLogin');
    expect(shown()).toEqual(['c', 'a', 'b']);
  });

  it('sorts members by how many sites they reach, every site last', () => {
    render(<UserList users={[
      { ...base, id: 'a', name: 'Ada', siteIds: null },
      { ...base, id: 'b', name: 'Bo', siteIds: ['s1', 's2'] },
      { ...base, id: 'c', name: 'Cy', siteIds: ['s1'] },
    ]} />);
    sortBy('sites');
    expect(shown()).toEqual(['c', 'b', 'a']);
  });

  it('has pages, and a search starts on the first one', () => {
    render(<UserList users={many(120)} />);
    expect(shown()).toHaveLength(50);
    fireEvent.click(screen.getByTestId('users-pager-next'));
    expect(shown()[0]).toBe('u50');
    fireEvent.change(screen.getByTestId('user-search'), { target: { value: 'person' } });
    expect(shown()[0]).toBe('u0');
  });

  it('a linked user on a later page is brought on screen once, and the pages stay usable', () => {
    const users = many(120);
    const { rerender } = render(<UserList users={users} highlightedUserId="u77" />);
    const row = screen.getByTestId('users-table-row-u77');
    expect(within(row).getByText('Person 077')).toHaveAttribute('aria-current', 'true');
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
    expect(scrollWithinNearest).toHaveBeenCalledWith(row, { block: 'center' });
    fireEvent.click(screen.getByTestId('users-pager-next'));
    expect(shown()[0]).toBe('u100');
    rerender(<UserList users={[...users]} highlightedUserId="u77" />);
    expect(shown()[0]).toBe('u100');
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
  });

  it('the organizations a member reaches open their records, and are text for a viewer who may not open them', () => {
    const organizations = ['Acme', 'Globex', 'Initech'].map((name, i) => ({ id: `o${i + 1}`, name }));
    const users: User[] = [
      { ...base, id: 'a', name: 'Ada', orgAccess: 'selected', orgIds: ['o1', 'o2'] },
      { ...base, id: 'b', name: 'Bo', orgAccess: 'selected', orgIds: ['o1', 'o2', 'o3', 'gone'] },
    ];
    const { rerender } = render(<UserList users={users} organizations={organizations} />);
    const two = within(screen.getByTestId('user-orgs-a'));
    expect(two.getByRole('link', { name: 'Acme' })).toHaveAttribute('href', '/organizations/o1');
    expect(screen.getByTestId('user-orgs-a')).toHaveTextContent('Acme, Globex');
    expect(within(screen.getByTestId('user-orgs-b')).getByText('Initech').closest('a')).toHaveAttribute('href', '/organizations/o3');
    opens.org = false;
    // A kept cell hears of a changed right through the store; this stand-in says nothing, so the rows are new.
    rerender(<UserList users={users.map((user) => ({ ...user }))} organizations={organizations} />);
    expect(screen.queryByRole('link', { name: 'Acme' })).toBeNull();
    expect(screen.getByTestId('user-orgs-a')).toHaveTextContent('Acme, Globex');
  });
});
