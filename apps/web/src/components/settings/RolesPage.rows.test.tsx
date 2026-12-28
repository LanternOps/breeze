import '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ granted: ['*:*'] as string[] }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (sel: (s: unknown) => unknown) =>
      sel({
        user: {
          permissions: session.granted.map((grant) => {
            const [resource, action] = grant.split(':');
            return { resource, action };
          }),
        },
        tokens: null,
      }),
    { getState: () => ({ tokens: null }) },
  ),
}));
vi.mock('@/hooks/useOrgScope', () => {
  const scope = { ready: true, status: 'resolved', scope: 'org', orgId: 'o-1', org: { id: 'o-1', name: 'Acme Dental' }, error: null };
  return { getOrgScope: () => scope, useOrgScope: () => scope };
});

import RolesPage from './RolesPage';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const role = (id: string, name: string, more: object = {}) => ({
  id, name, description: null, scope: 'partner', isSystem: false, userCount: 0, parentRoleId: null,
  createdAt: '2026-01-01T12:00:00Z', updatedAt: '2026-01-01T12:00:00Z', ...more,
});
const ROLES = [
  role('admin', 'Partner Admin', { isSystem: true }),
  role('desk', 'Service desk'),
  role('org-admin', 'Org Admin', { isSystem: true, scope: 'organization' }),
  role('front', 'Front office', { scope: 'organization', userCount: 2 }),
  role('child', 'Night shift', { parentRoleId: 'desk', parentRoleName: 'Service desk' }),
];
const CATALOG = {
  permissions: [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }],
  resourceLabels: { devices: 'Devices' },
  actionLabels: { read: 'Read', write: 'Write' },
};

let granted: Record<string, { resource: string; action: string }[]>;
let answerList: () => Response | Promise<Response>;
beforeEach(() => {
  vi.clearAllMocks();
  session.granted = ['*:*'];
  granted = { admin: [{ resource: '*', action: '*' }], desk: [{ resource: 'devices', action: 'read' }] };
  answerList = () => json({ data: ROLES });
  fetchMock.mockImplementation(async (url, init) => {
    if (url === '/roles') return answerList();
    if (url === '/permissions/catalog') return json(CATALOG);
    if (String(url).endsWith('/effective-permissions')) {
      return json({
        permissions: [
          { resource: 'devices', action: 'write', inherited: false },
          { resource: 'devices', action: 'read', inherited: true, sourceRoleId: 'desk', sourceRoleName: 'Service desk' },
        ],
      });
    }
    if (String(url).endsWith('/users')) return json({ data: [{ id: 'u', name: 'Kim', email: 'kim@example.com', status: 'disabled' }] });
    if (init?.method) return json({ success: true });
    const id = String(url).split('/').pop()!;
    return json({ ...ROLES.find(r => r.id === id), permissions: granted[id] ?? [] });
  });
});

async function openPage() {
  render(<RolesPage />);
  await screen.findAllByText('Service desk');
}
const row = (id: string) => screen.getByTestId(`role-row-${id}`);

describe('RolesPage — whose role a row is', () => {
  it('says partner or organization, and names the organization of its own role', async () => {
    await openPage();
    expect(screen.getByRole('columnheader', { name: 'Scope' })).toBeInTheDocument();
    expect(screen.getByTestId('role-scope-admin')).toHaveTextContent('Partner');
    expect(screen.getByTestId('role-scope-desk')).toHaveTextContent('Partner');
    expect(screen.getByTestId('role-scope-org-admin')).toHaveTextContent('Organization');
    expect(screen.getByTestId('role-scope-front')).toHaveTextContent('Acme Dental');
  });
});

describe('RolesPage — permissions in the row', () => {
  const checked = () => within(screen.getByTestId('role-permissions')).getAllByRole<HTMLInputElement>('checkbox').filter(c => c.checked);

  it('a custom role opens too', async () => {
    await openPage();
    const name = screen.getByRole('button', { name: 'Service desk' });
    expect(name).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(name);
    expect(name).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(checked()).toHaveLength(1));
  });

  it('with what it inherits', async () => {
    await openPage();
    fireEvent.click(screen.getByRole('button', { name: 'Night shift' }));
    await waitFor(() => expect(checked()).toHaveLength(2));
  });

  it('the number of users opens the users and not the row', async () => {
    await openPage();
    fireEvent.click(within(row('front')).getByRole('button', { name: '2 users' }));
    expect(await screen.findByText('Kim')).toBeInTheDocument();
    expect(screen.getByText('Disabled')).toBeInTheDocument();
    expect(screen.queryByTestId('role-permissions')).toBeNull();
  });
});

describe('RolesPage — offers only what the server allows', () => {
  const actions = () => ['Create Role', 'Clone', 'Edit', 'Delete'].filter(name => screen.queryAllByRole('button', { name }).length > 0);
  it.each([
    [['users:read'], []],
    [['users:read', 'users:write'], ['Create Role', 'Clone', 'Edit']],
    [['users:read', 'users:delete'], ['Delete']],
  ])('%j', async (given, offered) => {
    session.granted = given;
    await openPage();
    expect(actions()).toEqual(offered);
  });

  it.each([
    ['a role that grants everything', ['*:*'], 'Partner Admin', /permissions for everything \(\*\)/],
    ['a role with a permission you do not have', ['users:read', 'users:write'], 'Service desk', /devices:read/],
  ])('Clone of %s says why not, before a form is filled in', async (_what, given, name, reason) => {
    session.granted = given;
    await openPage();
    fireEvent.click(within(screen.getByRole('button', { name }).closest('tr')!).getByRole('button', { name: 'Clone' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(reason) })));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('RolesPage — a late answer', () => {
  it('does not replace the form that was opened after it', async () => {
    await openPage();
    let late = (_: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    fireEvent.click(within(row('desk')).getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Role' }));
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getAllByRole('textbox')[0]!;
    fireEvent.change(name, { target: { value: 'Weekend crew' } });
    await act(async () => late(json({ ...ROLES[1], permissions: granted.desk })));
    expect(within(screen.getByRole('dialog')).getAllByRole('textbox')[0]).toHaveValue('Weekend crew');
  });
});

describe('RolesPage — after an action', () => {
  it('the list, its search and the open row stay, with the permissions read again', async () => {
    await openPage();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Service' } });
    fireEvent.click(screen.getByRole('button', { name: 'Service desk' }));
    await screen.findByTestId('role-permissions');
    fireEvent.click(within(row('desk')).getByRole('button', { name: 'Edit' }));
    await screen.findByRole('dialog');
    const save = screen.getByRole('button', { name: 'Save Changes' });
    await waitFor(() => expect(save).toBeEnabled());
    granted.desk = CATALOG.permissions;
    const before = screen.getByRole('searchbox');
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('searchbox')).toBe(before);
    expect(before).toHaveValue('Service');
    await waitFor(() =>
      expect(within(screen.getByTestId('role-permissions')).getAllByRole<HTMLInputElement>('checkbox').filter(c => c.checked)).toHaveLength(2));
  });
});
