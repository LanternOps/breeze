import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('who may change profiles, and whose they are', () => {
  const profile = (over: Record<string, unknown>) => ({ id: 'p1', orgId: 'org-1', partnerId: null, orgName: 'Acme', name: 'Server', selections: {}, isActive: true, inUseByPolicies: 0, ...over });
  const serve = (body: unknown, ok = true, status = 200) => fetchMock.mockImplementation(async () => makeJsonResponse(body, ok, status));
  const names = () => screen.queryAllByRole('button').map((button) => button.textContent?.trim());

  beforeEach(() => {
    scope.value = 'org';
    session.user = { permissions: [{ resource: 'backup', action: '*' }], canManagePartnerWide: true };
  });

  it('names the policies that keep a profile, as links, when the server refuses its deletion (F32)', async () => {
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'DELETE'
      ? makeJsonResponse({ error: 'In use', referencingPolicies: [{ policyId: 'cp-1', policyName: 'Servers' }, { policyId: 'cp-2', policyName: 'Laptops' }] }, false, 409)
      : makeJsonResponse({ data: [profile({})], canWrite: true })));
    render(<BackupProfilesTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1)!);
    const names = await screen.findByTestId('backup-profile-used-by');
    expect(within(names).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Servers', '/configuration-policies/cp-1'], ['Laptops', '/configuration-policies/cp-2'],
    ]);
    expect(screen.getByText(/used by 2 configuration policies/)).toBeInTheDocument();
  });

  it('offers New, Edit and Delete to a role with the permission', async () => {
    serve({ data: [profile({})], canWrite: true });
    render(<BackupProfilesTab />);
    await screen.findByText('Server');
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
    await screen.findByText('Server');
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
    await screen.findByText('Shared');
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
    expect(await screen.findByText('Acme')).toBeInTheDocument();
    fireEvent.click(screen.getByText('New profile'));
    fireEvent.click(await screen.findByText('Blank'));
    await screen.findByPlaceholderText('e.g. Server');
    expect(document.querySelectorAll('input[name="profileOwnerScope"]')).toHaveLength(1);
    expect(document.querySelector('input[name="profileOwnerScope"]')).toHaveAttribute('value', 'partner');
  });
});
