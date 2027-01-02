import { i18n, loadLocale } from '@/lib/i18n';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ granted: ['*:*'] as string[], scope: 'partner', fullAccess: true }));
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
          canManagePartnerWide: session.fullAccess,
        },
        tokens: { accessToken: `h.${btoa(JSON.stringify({ scope: session.scope, partnerId: 'p-1', orgId: 'o-1' }))}.s` },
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
import { tabFromHash } from '../organizations/record/orgRecordTabs';
import { parseListHash } from '../shared/list/useListHashState';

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
  window.location.hash = '';
  window.localStorage.clear();
  session.granted = ['*:*'];
  session.scope = 'partner';
  session.fullAccess = true;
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
const row = (id: string) => screen.getByTestId(`roles-list-table-row-${id}`);
const rowIds = () => screen.queryAllByTestId(/^roles-list-table-row-/).map(el => el.getAttribute('data-testid')!.replace('roles-list-table-row-', ''));
const openMenu = (id: string) => fireEvent.click(within(row(id)).getByTestId(`roles-list-menu-${id}`));
const search = (value: string) => {
  const box = screen.getByTestId('roles-list-search');
  fireEvent.change(box, { target: { value } });
  fireEvent.keyDown(box, { key: 'Enter' });
};

describe('RolesPage — whose role a row is', () => {
  it('says partner or organization, and names the organization of its own role', async () => {
    await openPage();
    expect(screen.getByRole('columnheader', { name: 'Scope' })).toBeInTheDocument();
    expect(within(row('admin')).getByText('Partner')).toBeInTheDocument();
    expect(within(row('desk')).getByText('Partner')).toBeInTheDocument();
    expect(within(row('org-admin')).getByText('Organization')).toBeInTheDocument();
    expect(within(row('front')).getByText('Acme Dental')).toBeInTheDocument();
  });
});

describe('RolesPage — the list', () => {
  it('is sorted by a column and narrowed by type and text, and its address opens the same rows', async () => {
    const first = render(<RolesPage />);
    await screen.findAllByText('Service desk');
    fireEvent.change(screen.getByRole('combobox', { name: 'Role type' }), { target: { value: 'custom' } });
    fireEvent.click(screen.getByTestId('roles-list-table-sort-users'));
    fireEvent.click(screen.getByTestId('roles-list-table-sort-users'));
    expect(rowIds()[0]).toBe('front');
    expect(rowIds()).not.toContain('admin');
    search('desk');
    expect(rowIds()).toEqual(['desk']);
    search('');
    const link = window.location.hash;
    const shown = rowIds();
    first.unmount();
    window.localStorage.clear();
    window.location.hash = link;
    await openPage();
    expect(rowIds()).toEqual(shown);
    expect(screen.getByRole('combobox', { name: 'Role type' })).toHaveValue('custom');
  });

  it('shows 50 roles on a page', async () => {
    answerList = () => json({ data: Array.from({ length: 60 }, (_, n) => role(`r${n}`, `Role ${n}`)) });
    render(<RolesPage />);
    await waitFor(() => expect(rowIds()).toHaveLength(50));
    expect(screen.getByTestId('roles-list-pager-range')).toBeInTheDocument();
  });

  it('says why a role with users cannot be deleted', async () => {
    await openPage();
    openMenu('front');
    const item = screen.getByTestId('roles-list-action-delete-front');
    expect(item).toHaveTextContent('Cannot delete role with assigned users');
    fireEvent.click(item);
    expect(screen.queryByRole('dialog', { name: 'Delete role' })).toBeNull();
  });
});

describe('RolesPage — the permissions of a role', () => {
  const checked = () => within(screen.getByTestId('role-permissions')).getAllByRole<HTMLInputElement>('checkbox').filter(c => c.checked);
  const openRole = (id: string, name: string) => fireEvent.click(within(row(id)).getByRole('button', { name }));

  it('open in a window for a custom role too, and Escape closes it', async () => {
    await openPage();
    openRole('desk', 'Service desk');
    const dialog = screen.getByRole('dialog', { name: 'Permissions for Service desk' });
    await waitFor(() => expect(checked()).toHaveLength(1));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('with what it inherits', async () => {
    await openPage();
    openRole('child', 'Night shift');
    await waitFor(() => expect(checked()).toHaveLength(2));
  });

  it('a wildcard is shown as every permission it grants', async () => {
    await openPage();
    openRole('admin', 'Partner Admin');
    await waitFor(() => expect(checked()).toHaveLength(2));
  });

  it('are read again when the window is opened again', async () => {
    await openPage();
    openRole('desk', 'Service desk');
    await waitFor(() => expect(checked()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    granted.desk = CATALOG.permissions;
    openRole('desk', 'Service desk');
    await waitFor(() => expect(checked()).toHaveLength(2));
  });

  it('are named in the language of the reader; one without a label keeps the name the server gives it', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (url === '/roles') return json({ data: ROLES });
      if (url === '/permissions/catalog') {
        return json({ permissions: [...CATALOG.permissions, { resource: 'moon_base', action: 'read' }, { resource: 'x_new', action: 'read' }], resourceLabels: { devices: 'Devices', moon_base: 'Moon Base' }, actionLabels: { read: 'Read', write: 'Write' } });
      }
      return json({ permissions: [] });
    });
    await openPage();
    await loadLocale('de-DE');
    await act(async () => { await i18n.changeLanguage('de-DE'); });
    try {
      openRole('desk', 'Service desk');
      expect(await screen.findByRole('checkbox', { name: 'Geräte: Lesen' })).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Moon Base: Lesen' })).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'x_new: Lesen' })).toBeInTheDocument();
    } finally {
      await act(async () => { await i18n.changeLanguage('en'); });
    }
  });
});

describe('RolesPage — the users of a role', () => {
  const openUsers = async (id: string, count: string) => {
    await openPage();
    fireEvent.click(within(row(id)).getByRole('button', { name: new RegExp(`^${count}: `) }));
    return screen.findByText('Kim');
  };

  it('open from their number, each name leading to the user', async () => {
    ROLES[0] = { ...ROLES[0]!, userCount: 1 };
    await openUsers('admin', '1 user');
    expect(screen.getByRole('link', { name: 'Kim' })).toHaveAttribute('href', '/settings/users#u');
    expect(screen.getByText('Disabled')).toBeInTheDocument();
    expect(screen.queryByTestId('role-permissions')).toBeNull();
  });

  it("of an organization's role lead a partner to that person in the organization's own users", async () => {
    await openUsers('front', '2 users');
    const href = screen.getByRole('link', { name: 'Kim' }).getAttribute('href')!;
    const [path, hash] = href.split('#');
    expect(path).toBe('/organizations/o-1');
    // As the record page and its list of users read it.
    expect(tabFromHash(`#${hash}`)).toBe('users');
    expect(parseListHash(`#${hash}`, { hashPrefix: 'users' }).search).toBe('kim@example.com');
  });

  it("of an organization's role lead a person of that organization to Users", async () => {
    session.scope = 'organization';
    await openUsers('front', '2 users');
    expect(screen.getByRole('link', { name: 'Kim' })).toHaveAttribute('href', '/settings/users#u');
  });

  it("of an organization's role are plain text for a partner member without access to every organization", async () => {
    session.fullAccess = false;
    await openUsers('front', '2 users');
    expect(screen.queryByRole('link', { name: 'Kim' })).toBeNull();
  });

  it('are plain text for someone who may not open the users', async () => {
    session.granted = ['roles:read'];
    await openPage();
    fireEvent.click(within(row('front')).getByRole('button', { name: '2 users: Front office' }));
    expect(await screen.findByText('Kim')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Kim' })).toBeNull();
  });
});

describe('RolesPage — offers only what the server allows', () => {
  const offered = () => {
    openMenu('desk');
    const found = [
      ...(screen.queryByRole('button', { name: 'Create Role' }) ? ['Create Role'] : []),
      ...['edit', 'clone'].filter(id => within(row('desk')).queryByTestId(`roles-list-inline-${id}-desk`)),
      ...['clone', 'delete'].filter(id => screen.queryByTestId(`roles-list-action-${id}-desk`)),
    ];
    return found;
  };
  it.each([
    [['users:read', 'users:write'], ['Create Role', 'edit', 'clone']],
    [['users:read', 'users:delete'], ['delete']],
  ])('%j', async (given, expected) => {
    session.granted = given;
    await openPage();
    expect(offered()).toEqual(expected);
  });

  it('nothing to someone who may only read', async () => {
    session.granted = ['users:read'];
    await openPage();
    expect(screen.queryByRole('button', { name: 'Create Role' })).toBeNull();
    expect(screen.queryByTestId('roles-list-menu-desk')).toBeNull();
  });

  it('only a copy of a built-in role', async () => {
    await openPage();
    expect(within(row('admin')).getByTestId('roles-list-inline-clone-admin')).toBeInTheDocument();
    expect(within(row('admin')).queryByTestId('roles-list-inline-edit-admin')).toBeNull();
    // Delete is in the row menu: the built-in role has none, the others do.
    expect(within(row('admin')).queryByTestId('roles-list-menu-admin')).toBeNull();
    expect(within(row('admin')).queryByRole('button', { name: /Delete/ })).toBeNull();
    openMenu('desk');
    expect(await screen.findByTestId('roles-list-action-delete-desk')).toBeInTheDocument();
  });

  it.each([
    ['a role that grants everything', ['*:*'], 'admin', /permissions for everything \(\*\)/],
    ['a role with a permission you do not have', ['users:read', 'users:write'], 'desk', /Devices: Read/],
  ])('Clone of %s says why not, before a form is filled in', async (_what, given, id, reason) => {
    session.granted = given;
    await openPage();
    if (id === 'admin') fireEvent.click(within(row(id)).getByTestId('roles-list-inline-clone-admin'));
    else {
      openMenu(id);
      fireEvent.click(screen.getByTestId(`roles-list-action-clone-${id}`));
    }
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(reason) })));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('RolesPage — a late answer', () => {
  it('does not replace the form that was opened after it', async () => {
    await openPage();
    let late = (_: Response) => {};
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    fireEvent.click(within(row('desk')).getByRole('button', { name: 'Edit: Service desk' }));
    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith('/roles/desk'));
    fireEvent.click(screen.getByRole('button', { name: 'Create Role' }));
    const dialog = await screen.findByRole('dialog');
    const name = within(dialog).getAllByRole('textbox')[0]!;
    fireEvent.change(name, { target: { value: 'Weekend crew' } });
    await act(async () => late(json({ ...ROLES[1], permissions: granted.desk })));
    expect(within(screen.getByRole('dialog')).getAllByRole('textbox')[0]).toHaveValue('Weekend crew');
  });
});

describe('RolesPage — after an action', () => {
  it('the list and its search stay', async () => {
    await openPage();
    search('Service');
    fireEvent.click(within(row('desk')).getByRole('button', { name: 'Edit: Service desk' }));
    await screen.findByRole('dialog');
    const save = screen.getByRole('button', { name: 'Save Changes' });
    await waitFor(() => expect(save).toBeEnabled());
    const before = screen.getByTestId('roles-list-search');
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('roles-list-search')).toBe(before);
    expect(before).toHaveValue('Service');
    expect(rowIds()).toEqual(['desk']);
  });
});

describe('RolesPage — saved, and the list is still being read', () => {
  let heldReads: Array<(res: Response) => void>;
  let refusal: Response | null;
  const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');
  beforeEach(() => { heldReads = []; refusal = null; });

  /** The first read is answered; from here on the test answers the list. */
  async function openHeld() {
    await openPage();
    answerList = () => new Promise<Response>((resolve) => { heldReads.push(resolve); }) as unknown as Response;
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => (init?.method && refusal ? refusal : answer(url, init)));
  }
  async function askDelete(id: string) {
    openMenu(id);
    fireEvent.click(screen.getByTestId(`roles-list-action-delete-${id}`));
    return within(await screen.findByRole('dialog')).getByRole('button', { name: /^Delete/ });
  }

  it('the question about a role and its row go at once, the message is there, and nothing is sent twice', async () => {
    await openHeld();
    const confirm = await askDelete('desk');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(heldReads).toHaveLength(1);
    expect(rowIds()).not.toContain('desk');
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(sent()).toHaveLength(1);
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });

  it('a refused deletion keeps the question and the row', async () => {
    await openHeld();
    refusal = json({ error: 'Role is in use' }, 409);
    const confirm = await askDelete('desk');
    fireEvent.click(confirm);
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(heldReads).toHaveLength(0);
  });

  it('the next window can be saved while the first read still runs, and that read does not count any more', async () => {
    await openHeld();
    for (const round of [1, 2]) {
      fireEvent.click(within(row('desk')).getByRole('button', { name: 'Edit: Service desk' }));
      await screen.findByRole('dialog');
      const save = screen.getByRole('button', { name: 'Save Changes' });
      await waitFor(() => expect(save).toBeEnabled());
      fireEvent.click(save);
      fireEvent.click(save);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(sent()).toHaveLength(round);
      expect(heldReads).toHaveLength(round);
    }
    const named = (name: string) => json({ data: ROLES.map((r) => (r.id === 'desk' ? { ...r, name } : r)) });
    await act(async () => heldReads[1]!(named('Newest')));
    await act(async () => heldReads[0]!(named('Older')));
    expect(within(row('desk')).getByText('Newest')).toBeInTheDocument();
  });
});
