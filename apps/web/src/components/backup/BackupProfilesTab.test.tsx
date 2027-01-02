import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import BackupProfilesTab from './BackupProfilesTab';
import { fetchWithAuth } from '../../stores/auth';

const scrollWithinNearest = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest }));

const session = vi.hoisted(() => ({
  user: { permissions: [{ resource: 'backup', action: '*' }], canManagePartnerWide: true } as Record<string, unknown>,
}));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (select: (state: unknown) => unknown) => select(session),
}));
const scope = vi.hoisted(() => ({ value: 'org' }));
vi.mock('@/hooks/useOrgScope', () => ({ useOrgScope: () => ({ ready: true, status: 'resolved', scope: scope.value, orgId: scope.value === 'org' ? 'org-1' : null }) }));

const fetchMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

afterEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('BackupProfilesTab validation scroll (#6494)', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    fetchMock.mockImplementation(async (input, init) => {
      void init;
      const url = String(input);
      if (url === '/backup/profiles?includeInactive=true') {
        return makeJsonResponse({ data: [] });
      }
      return makeJsonResponse({}, false, 404);
    });
  });

  it('scrolls to the name field when the blank template is saved with no name and no source', async () => {
    render(<BackupProfilesTab />);

    fireEvent.click(await screen.findByText('New profile'));
    fireEvent.click(await screen.findByText('Blank'));

    expect(await screen.findByPlaceholderText('e.g. Server')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Save'));

    // Both `name` and `sources` are invalid; FIELD_ERROR_ORDER puts `name`
    // first, so the scroll must target the name field, not the sources
    // section further down.
    expect(await screen.findByText('Profile name is required')).toBeInTheDocument();
    await waitFor(() =>
      expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByPlaceholderText('e.g. Server').parentElement, { block: 'center', behavior: 'smooth' })
    );
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
  });

  it('scrolls to the sources section when only the source selection is invalid', async () => {
    render(<BackupProfilesTab />);

    fireEvent.click(await screen.findByText('New profile'));
    fireEvent.click(await screen.findByText('Blank'));

    const nameInput = await screen.findByPlaceholderText('e.g. Server');
    fireEvent.change(nameInput, { target: { value: 'Nightly desktops' } });

    fireEvent.click(screen.getByText('Save'));

    expect(await screen.findByText('Enable at least one data source')).toBeInTheDocument();
    await waitFor(() =>
      expect(scrollWithinNearest).toHaveBeenCalledWith(screen.getByText('Enable at least one data source').parentElement, { block: 'center', behavior: 'smooth' })
    );
    expect(scrollWithinNearest).toHaveBeenCalledTimes(1);
  });
});

it('says that the profiles could not be loaded, with Retry, not that there are none (F33)', async () => {
  let broken = true;
  fetchMock.mockImplementation(async () => (broken ? makeJsonResponse({}, false) : makeJsonResponse({ data: [] })));
  render(<BackupProfilesTab />);
  const failed = await screen.findByTestId('backup-profiles-error');
  expect(screen.queryByText('No backup profiles yet')).toBeNull();
  broken = false;
  fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No backup profiles yet')).toBeInTheDocument();
});

it('takes an answer that is not JSON for a failed read, with Retry', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let broken = true;
  fetchMock.mockImplementation(async () => (broken ? new Response('<!doctype html>', { status: 200 }) : makeJsonResponse({ data: [] })));
  render(<BackupProfilesTab />);
  const failed = await screen.findByTestId('backup-profiles-error');
  expect(screen.queryByText('No backup profiles yet')).toBeNull();
  broken = false;
  fireEvent.click(within(failed).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('No backup profiles yet')).toBeInTheDocument();
});

/** The list as a table; the phone's cards hold the same rows again. */
const table = async () => within(await screen.findByTestId('backup-profiles-table'));

describe('who may change profiles, and whose they are', () => {
  const profile = (over: Record<string, unknown>) => ({ id: 'p1', orgId: 'org-1', partnerId: null, orgName: 'Acme', name: 'Server', selections: {}, isActive: true, inUseByPolicies: 0, ...over });
  const serve = (body: unknown, ok = true, status = 200) => fetchMock.mockImplementation(async () => makeJsonResponse(body, ok, status));
  /** The buttons and the row's actions, by their words; the list's own controls left out. */
  const names = () => [
    ...['New profile', 'Edit'].filter((name) => screen.queryAllByRole('button', { name }).length > 0),
    ...(screen.queryAllByRole('button', { name: /^Actions for/ }).length > 0 ? ['Delete'] : []),
  ];
  const askToDelete = async () => {
    fireEvent.click(await (await table()).findByRole('button', { name: 'Actions for Server' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
  };

  beforeEach(() => {
    scope.value = 'org';
    session.user = { permissions: [{ resource: 'backup', action: '*' }], canManagePartnerWide: true };
  });

  it('names the policies that keep a profile, as links, when the server refuses its deletion (F32)', async () => {
    session.user = { permissions: [{ resource: 'backup', action: '*' }, { resource: 'devices', action: 'read' }] };
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'DELETE'
      ? makeJsonResponse({ error: 'In use', referencingPolicies: [{ policyId: 'cp-1', policyName: 'Servers' }, { policyId: 'cp-2', policyName: 'Laptops' }] }, false, 409)
      : makeJsonResponse({ data: [profile({})], canWrite: true })));
    render(<BackupProfilesTab />);
    await askToDelete();
    fireEvent.click(await screen.findByTestId('backup-profile-delete-confirm'));
    const names = await screen.findByTestId('backup-profile-used-by');
    expect(within(names).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Servers', '/configuration-policies/cp-1'], ['Laptops', '/configuration-policies/cp-2'],
    ]);
    expect(screen.getByText(/used by 2 configuration policies/)).toBeInTheDocument();
  });

  it('offers New, Edit and Delete to a role with the permission', async () => {
    serve({ data: [profile({})], canWrite: true });
    render(<BackupProfilesTab />);
    await (await table()).findByText('Server');
    expect(names()).toEqual(['New profile', 'Edit', 'Delete']);
    expect(screen.queryByText('Acme')).toBeNull();
  });

  it.each([
    ['the role may only read', { permissions: [{ resource: 'backup', action: 'read' }] }, {}],
    ['the server refuses a user limited to sites', { permissions: [{ resource: 'backup', action: '*' }] }, { canWrite: false }],
  ])('offers none of them when %s', async (_name, user, body) => {
    session.user = user;
    serve({ data: [profile({})], ...body });
    const { unmount } = render(<BackupProfilesTab />);
    await (await table()).findByText('Server');
    expect(names()).toEqual([]);
    unmount();
    serve({ data: [], ...body });
    render(<BackupProfilesTab />);
    await screen.findByText('No backup profiles yet');
    expect(names()).toEqual([]);
  });

  it('offers no change of a profile for all organizations without the right to it', async () => {
    session.user = { permissions: [{ resource: 'backup', action: '*' }], canManagePartnerWide: false };
    serve({ data: [profile({ id: 'p2', orgId: null, partnerId: 'pa', orgName: null, name: 'Shared' })] });
    render(<BackupProfilesTab />);
    await (await table()).findByText('Shared');
    expect(names()).toEqual(['New profile']);
  });

  it('says that access is missing, without Retry, when the list is refused', async () => {
    serve({ error: 'Forbidden' }, false, 403);
    render(<BackupProfilesTab />);
    expect(await screen.findByText(/have permission/i)).toBeInTheDocument();
    expect(names()).toEqual([]);
  });

  it('names the owner while all organizations are in view, and creates only for all of them', async () => {
    scope.value = 'all';
    serve({ data: [profile({})], canWrite: true });
    render(<BackupProfilesTab />);
    expect(await (await table()).findByText('Acme')).toBeInTheDocument();
    fireEvent.click(screen.getByText('New profile'));
    fireEvent.click(await screen.findByText('Blank'));
    await screen.findByPlaceholderText('e.g. Server');
    expect(document.querySelectorAll('input[name="profileOwnerScope"]')).toHaveLength(1);
    expect(document.querySelector('input[name="profileOwnerScope"]')).toHaveAttribute('value', 'partner');
  });

  const policies = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `cp-${i + 1}`, name: `Policy ${i + 1}` }));
  const withDevices = { permissions: [{ resource: 'backup', action: '*' }, { resource: 'devices', action: 'read' }], canManagePartnerWide: true };
  const requests = () => fetchMock.mock.calls.filter(([, init]) => init?.method).map(([url, init]) => `${init!.method} ${url}`);

  it('names the configuration policies that use a profile, as links, and how many more there are', async () => {
    session.user = withDevices;
    serve({ data: [profile({ inUseByPolicies: 4, policies: policies(2) })] });
    render(<BackupProfilesTab />);
    const cell = within(await (await table()).findByTestId('backup-profile-policies-p1'));
    expect(cell.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Policy 1', '/configuration-policies/cp-1'], ['Policy 2', '/configuration-policies/cp-2'],
    ]);
    expect(cell.getByText('and 2 more')).toBeInTheDocument();
    expect((await table()).getByText('Used by 4 configuration policies')).toBeInTheDocument();
  });

  it('shows the rest of many names on request', async () => {
    session.user = withDevices;
    serve({ data: [profile({ inUseByPolicies: 6, policies: policies(5) })] });
    render(<BackupProfilesTab />);
    const cell = within(await (await table()).findByTestId('backup-profile-policies-p1'));
    expect(cell.getAllByRole('link')).toHaveLength(3);
    fireEvent.click(cell.getByRole('button', { name: 'and 3 more' }));
    expect(cell.getAllByRole('link')).toHaveLength(5);
    expect(cell.getByText('and 1 more')).toBeInTheDocument();
  });

  it('shows the number alone when the server sends no names', async () => {
    session.user = withDevices;
    serve({ data: [profile({ inUseByPolicies: 2 })] });
    render(<BackupProfilesTab />);
    expect(await (await table()).findByText('Used by 2 configuration policies')).toBeInTheDocument();
    expect(screen.queryByTestId('backup-profile-policies-p1')).toBeNull();
  });

  it('names the policies without a link for a person who may not open them', async () => {
    serve({ data: [profile({ inUseByPolicies: 1, policies: policies(1) })] });
    render(<BackupProfilesTab />);
    const cell = within(await (await table()).findByTestId('backup-profile-policies-p1'));
    expect(cell.getByText('Policy 1')).toBeInTheDocument();
    expect(cell.queryByRole('link')).toBeNull();
  });

  it('asks before it deletes a profile, by name, and sends the one request', async () => {
    serve({ data: [profile({})], canWrite: true });
    render(<BackupProfilesTab />);
    await askToDelete();
    const question = await screen.findByRole('dialog');
    expect(question).toHaveTextContent('Delete "Server"? This cannot be undone.');
    expect(requests()).toEqual([]);
    fireEvent.click(within(question).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(requests()).toEqual(['DELETE /backup/profiles/p1']));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  describe('where the focus is after a deletion', () => {
    /** Deletes the n-th row with the keyboard; the next read has what is left. */
    const remove = async (rows: object[], n: number) => {
      let left = rows;
      fetchMock.mockImplementation(async (_url, init) => {
        if (init?.method !== 'DELETE') return makeJsonResponse({ data: left });
        left = rows.filter((_row, index) => index !== n);
        return makeJsonResponse({ success: true });
      });
      render(<BackupProfilesTab />);
      const menu = (await (await table()).findAllByRole('button', { name: /^Actions for/ }))[n]!;
      menu.focus();
      fireEvent.click(menu);
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
      const confirm = await screen.findByTestId('backup-profile-delete-confirm');
      confirm.focus();
      fireEvent.click(confirm);
    };

    it('goes to the next profile', async () => {
      await remove([profile({}), profile({ id: 'p2', name: 'Mail' }), profile({ id: 'p3', name: 'Files' })], 0);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(document.activeElement?.closest('[data-focus-row]')).toHaveAttribute('data-focus-row', expect.stringMatching(/p2|p3/)));
    });

    it('goes to the heading when it was the only one', async () => {
      await remove([profile({})], 0);
      expect(await screen.findByText('No backup profiles yet')).toBeInTheDocument();
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Backup Profiles' })).toHaveFocus());
    });
  });

  it('offers no deletion of a profile in use, and says which policies use it', async () => {
    session.user = withDevices;
    serve({ data: [profile({ inUseByPolicies: 2, policies: policies(1) })] });
    render(<BackupProfilesTab />);
    await askToDelete();
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/used by 2 configuration policies/)).toBeInTheDocument();
    expect(dialog.getByRole('link', { name: 'Policy 1' })).toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  describe('what is open is in the address', () => {
    const nameField = () => screen.findByLabelText('Name');

    it('opens the profile of the address, and keeps typed text when the page renders again', async () => {
      window.history.replaceState(null, '', '/backup#profiles&profile=p1');
      serve({ data: [profile({})] });
      const { rerender } = render(<BackupProfilesTab />);
      expect(await nameField()).toHaveValue('Server');
      fireEvent.change(await nameField(), { target: { value: 'Servers 2' } });
      rerender(<BackupProfilesTab />);
      expect(await nameField()).toHaveValue('Servers 2');
    });

    it('names the edited profile in the address, and Cancel takes it out after the question about typed text', async () => {
      window.history.replaceState(null, '', '/backup#profiles');
      serve({ data: [profile({})] });
      render(<BackupProfilesTab />);
      fireEvent.click(await (await table()).findByRole('button', { name: 'Edit' }));
      fireEvent.change(await nameField(), { target: { value: 'Other' } });
      expect(window.location.hash).toBe('#profiles&profile=p1');
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(await nameField()).toHaveValue('Other');
      fireEvent.click(screen.getByTestId('settings-discard-confirm'));
      expect(await (await table()).findByText('Server')).toBeInTheDocument();
      expect(window.location.hash).toBe('#profiles');
    });

    it('opens the template of the address', async () => {
      window.history.replaceState(null, '', '/backup#profiles&profile=new&template=blank');
      serve({ data: [] });
      render(<BackupProfilesTab />);
      expect(await nameField()).toHaveValue('');
    });

    it('says so when the profile of the address is not there, and clears the address', async () => {
      window.history.replaceState(null, '', '/backup#profiles&profile=gone');
      serve({ data: [profile({})] });
      render(<BackupProfilesTab />);
      expect(await screen.findByTestId('backup-profile-link-not-found')).toBeInTheDocument();
      expect(window.location.hash).toBe('#profiles');
    });
  });
});
