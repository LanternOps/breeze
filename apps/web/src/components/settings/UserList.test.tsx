import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { i18n } from '@/lib/i18n';
import UserList, { type User } from './UserList';

const base: User = {
  id: 'user-1',
  name: 'Pat Example',
  email: 'pat@example.com',
  role: 'Technician',
  status: 'active',
  lastLogin: 'Never',
};

function renderRow(user: User) {
  return render(<UserList users={[user]} currentUserId="admin-1" onResetMfa={() => {}} />);
}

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
    expect(screen.getByRole('button', { name: 'Reset MFA' })).toBeInTheDocument();
  });

  it('W-2: hides Reset MFA when mfaProtected=false even if a stale mfaEnabled=true is sent', () => {
    renderRow({ ...base, mfaEnabled: true, mfaProtected: false });
    expect(screen.queryByRole('button', { name: 'Reset MFA' })).toBeNull();
  });

  it('W-3: falls back to mfaEnabled when the payload has no mfaProtected (legacy API)', () => {
    renderRow({ ...base, mfaEnabled: true });
    expect(screen.getByRole('button', { name: 'Reset MFA' })).toBeInTheDocument();
    cleanup();
    renderRow({ ...base, mfaEnabled: false });
    expect(screen.queryByRole('button', { name: 'Reset MFA' })).toBeNull();
  });

  it('W-3b: hides Reset MFA for a user with no factors at all (no mfaEnabled, no mfaProtected)', () => {
    renderRow(base);
    expect(screen.queryByRole('button', { name: 'Reset MFA' })).toBeNull();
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
    render(<UserList users={[invited]} />);
    for (const id of ['user-list-invite', 'user-edit-user-1', 'user-remove-user-1', 'user-reset-mfa-user-1', 'user-resend-invite-user-1']) {
      expect(screen.queryByTestId(id), id).toBeNull();
    }
  });

  it('offers each one with its handler', () => {
    const noop = () => {};
    render(<UserList users={[invited]} onInvite={noop} onEdit={noop} onRemove={noop} onResetMfa={noop} onResendInvite={noop} />);
    for (const id of ['user-list-invite', 'user-edit-user-1', 'user-remove-user-1', 'user-reset-mfa-user-1', 'user-resend-invite-user-1']) {
      expect(screen.getByTestId(id), id).toBeInTheDocument();
    }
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
  const rows = () => screen.getAllByTestId(/^user-row-/).map(row => row.getAttribute('data-testid'));
  const sorted = ['user-row-u-1', 'user-row-u-2', 'user-row-u-3', 'user-row-u-4'];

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
    expect(screen.getByTestId('user-move-to-org-user-1')).toHaveTextContent('Move to organization…');
    rerender(list('user-1', () => {}));
    expect(screen.queryByTestId('user-move-to-org-user-1')).toBeNull();
    rerender(list('admin-1'));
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
