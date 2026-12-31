import { fireEvent, render, waitFor } from '@testing-library/react';
import { screen } from './desktopTestUtils';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import BaselineList from './BaselineList';
import type { Baseline } from './BaselineFormModal';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const authState = vi.hoisted(() => ({ user: null as null | { permissions: { resource: string; action: string }[] } }));
vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: authState.user, tokens: null })
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const orgStoreState: {
  currentOrgId: string | null;
  organizations: unknown[];
  organizationsLoaded: boolean;
  allOrgs: boolean;
  error: string | null;
} = {
  currentOrgId: 'org-1',
  organizations: [{ id: 'org-1', name: 'Acme' }],
  organizationsLoaded: true,
  allOrgs: false,
  error: null
};

vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector?: (s: typeof orgStoreState) => unknown) =>
    selector ? selector(orgStoreState) : orgStoreState
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const existing: Baseline = {
  id: 'baseline-1',
  orgId: 'org-other',
  name: 'Windows CIS L1',
  osType: 'windows',
  profile: 'cis_l1',
  settings: {},
  isActive: true,
  createdBy: null,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
};

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

function postBody(): Record<string, unknown> {
  const call = fetchWithAuthMock.mock.calls.find(
    ([, init]) => (init as RequestInit | undefined)?.method === 'POST'
  );
  if (!call) throw new Error('no POST request was made');
  return JSON.parse(String((call[1] as RequestInit).body));
}

describe('BaselineList active toggle org scoping', () => {
  beforeEach(() => {
    orgStoreState.currentOrgId = 'org-1';
    fetchWithAuthMock.mockImplementation(async (_url, init) =>
      (init as RequestInit | undefined)?.method === 'POST'
        ? jsonResponse({})
        : jsonResponse({ data: [existing] })
    );
  });

  // Toggling sends `id`, so it takes the same (id, orgId) update path as the
  // form — the header selection would 404 the row it is displaying.
  it('sends the baseline own org, not the selected org', async () => {
    render(<BaselineList />);

    const toggle = await screen.findByRole('button', { name: 'Active' });
    await userEvent.click(toggle);

    await waitFor(() => expect(postBody()).toMatchObject({ id: 'baseline-1', orgId: 'org-other' }));
  });

  it('still sends the baseline own org from fleet view', async () => {
    orgStoreState.currentOrgId = null;
    render(<BaselineList />);

    const toggle = await screen.findByRole('button', { name: 'Active' });
    await userEvent.click(toggle);

    await waitFor(() => expect(postBody()).toMatchObject({ id: 'baseline-1', orgId: 'org-other' }));
  });
});

// The switch sends what it changes. The rest of the row may be older than what
// is stored, because someone else can edit the baseline while this list is open.
describe('BaselineList active switch changes only the active state', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    orgStoreState.currentOrgId = 'org-1';
  });

  it.each([
    ['a template baseline', 'cis_l1', true, 'Active'],
    ['a custom baseline', 'custom', false, 'Inactive']
  ] as const)('sends the id and the new value for %s', async (_label, profile, isActive, button) => {
    const row: Baseline = { ...existing, profile, isActive, settings: { 'auditpol:Logon': 'Success' } };
    fetchWithAuthMock.mockImplementation(async (_url, init) =>
      (init as RequestInit | undefined)?.method === 'POST' ? jsonResponse({}) : jsonResponse({ data: [row] })
    );
    render(<BaselineList />);

    await userEvent.click(await screen.findByRole('button', { name: button }));

    // orgId only says where to look the row up; the switch cannot change it.
    await waitFor(() =>
      expect(postBody()).toEqual({ id: 'baseline-1', orgId: 'org-other', isActive: !isActive })
    );
  });

  it("keeps a second person's newer settings and name", async () => {
    // The server merges what a request sends into the stored row.
    let stored: Baseline = { ...existing, settings: { 'auditpol:Logon': 'Success' } };
    fetchWithAuthMock.mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method !== 'POST') return jsonResponse({ data: [stored] });
      stored = { ...stored, ...JSON.parse(String((init as RequestInit).body)) };
      return jsonResponse(stored);
    });
    render(<BaselineList />);
    const toggle = await screen.findByRole('button', { name: 'Active' });

    // The second person saves while the first still has the old list open.
    const newer = { 'auditpol:Logon': 'Success and Failure' };
    stored = { ...stored, name: 'Renamed by B', settings: newer };
    await userEvent.click(toggle);

    expect(await screen.findByRole('button', { name: 'Inactive' })).toBeInTheDocument();
    expect(screen.getByText('Renamed by B')).toBeInTheDocument();
    expect(stored).toMatchObject({ name: 'Renamed by B', settings: newer, isActive: false });
  });
});

// The list answer says whether the caller may change baselines.
describe('BaselineList for a caller limited to some sites', () => {
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
  });

  it('disables the switch and offers no create or edit', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ data: [existing], canManage: false }));
    render(<BaselineList />);

    expect(await screen.findByText('Windows CIS L1')).toBeInTheDocument();
    expect(screen.getByTestId('audit-baselines-read-only')).toHaveTextContent('Your access is limited to some sites');
    expect(screen.queryByRole('button', { name: 'New Baseline' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Active' })).toBeDisabled();
    expect(screen.queryByTitle('Edit')).toBeNull();
  });

  it('says so, and offers no change, to a caller without the permission', async () => {
    authState.user = { permissions: [{ resource: 'audit', action: 'read' }] };
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ data: [existing], canManage: true }));
    render(<BaselineList />);
    expect(await screen.findByTestId('audit-baselines-read-only')).toHaveTextContent('You do not have permission to change baselines.');
    expect(screen.getByRole('button', { name: 'Active' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'New Baseline' })).toBeNull();
    authState.user = null;
  });

  it('does not suggest creating one when there are none', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ data: [], canManage: false }));
    render(<BaselineList />);

    expect(await screen.findByText('No baselines configured.')).toBeInTheDocument();
    expect(screen.queryByText(/Create one/)).toBeNull();
  });

  it('offers everything when the caller may change them', async () => {
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ data: [existing], canManage: true }));
    render(<BaselineList />);

    expect(await screen.findByRole('button', { name: 'Active' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New Baseline' })).toBeInTheDocument();
    expect(screen.getByTitle('Edit')).toBeInTheDocument();
    expect(screen.queryByTestId('audit-baselines-read-only')).toBeNull();
  });
});

// The API has no route that deletes a baseline, so the page does not offer it.
describe('BaselineList offers no delete', () => {
  it('shows Edit but no Delete on a row', async () => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ data: [existing] }));
    render(<BaselineList />);

    expect(await screen.findByTitle('Edit')).toBeInTheDocument();
    expect(screen.queryByTitle('Delete')).toBeNull();
  });
});

describe('BaselineList makes one baseline active', () => {
  const macOther = { ...existing, id: 'b-mac', name: 'Mac', osType: 'macos' as const };
  const inactive = { ...existing, id: 'b-2', name: 'Windows CIS L2', isActive: false };
  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(async (_url, init) =>
      (init as RequestInit | undefined)?.method === 'POST' ? jsonResponse({}) : jsonResponse({ data: [existing, macOther, inactive] }));
  });

  it('asks first when that switches another one off, and names it', async () => {
    render(<BaselineList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Inactive' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Make “Windows CIS L2” the active baseline?');
    expect(dialog).toHaveTextContent('This switches off Windows CIS L1:');
    expect(fetchWithAuthMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);
    await userEvent.click(screen.getByTestId('audit-baseline-activate-confirm'));
    await waitFor(() => expect(postBody()).toEqual({ id: 'b-2', orgId: 'org-other', isActive: true }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message: '“Windows CIS L2” is active now.' })));
  });

  it('with all organizations in view, says whose each baseline is', async () => {
    orgStoreState.currentOrgId = null;
    orgStoreState.organizations = [{ id: 'org-other', name: 'Contoso' }];
    render(<BaselineList />);
    expect(await screen.findByRole('columnheader', { name: 'Organization' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Contoso' })[0]).toHaveAttribute('href', '/organizations/org-other');
  });
});

describe('BaselineList search, filters and order', () => {
  /** The API: it keeps what is posted. */
  function store() {
    const rows: Baseline[] = [existing, linux];
    fetchWithAuthMock.mockImplementation(async (_url, init) => {
      if ((init as RequestInit | undefined)?.method !== 'POST') return jsonResponse({ data: [...rows] });
      const body = JSON.parse(String((init as RequestInit).body)) as Partial<Baseline>;
      const at = rows.findIndex((bl) => bl.id === body.id);
      const saved = { ...(rows[at] ?? { ...existing, id: 'b-new' }), ...body };
      if (at < 0) rows.push(saved); else rows[at] = saved;
      return jsonResponse(saved);
    });
  }

  const mac = { ...existing, id: 'b-mac', name: 'Mac laptops', osType: 'macos' as const, isActive: false, updatedAt: '2026-08-03T00:00:00.000Z' };
  const linux = { ...existing, id: 'b-linux', name: 'All servers', osType: 'linux' as const, orgId: 'org-1', updatedAt: '2026-08-02T00:00:00.000Z' };
  const names = () => screen.getAllByRole('link').map((link) => link.textContent).filter((name) => name !== 'Contoso' && name !== 'Acme');

  beforeEach(() => {
    window.location.hash = '#baselines';
    orgStoreState.currentOrgId = 'org-1';
    orgStoreState.organizations = [{ id: 'org-1', name: 'Acme' }, { id: 'org-other', name: 'Contoso' }];
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockResolvedValue(jsonResponse({ data: [existing, mac, linux] }));
  });

  it('shows only the baselines of the chosen system and state, counts those, and keeps the choice in the address', async () => {
    render(<BaselineList />);
    fireEvent.change(await screen.findByTestId('audit-baselines-filter-state'), { target: { value: 'active' } });
    expect(names()).toEqual(['Windows CIS L1', 'All servers']);
    expect(screen.getByText('2 of 3 baselines')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('audit-baselines-filter-os'), { target: { value: 'linux' } });
    expect(names()).toEqual(['All servers']);
    expect(window.location.hash).toBe('#baselines&os=linux&state=active');
  });

  it('opens a link with a search and an order as it was shared', async () => {
    window.location.hash = '#baselines&q=l&sort=name.asc';
    render(<BaselineList />);
    await waitFor(() => expect(names()).toEqual(['All servers', 'Mac laptops', 'Windows CIS L1']));
    expect(screen.getByRole('columnheader', { name: /Name/ })).toHaveAttribute('aria-sort', 'ascending');
  });

  it('sorts by a column, and the other way round on a second press', async () => {
    render(<BaselineList />);
    await userEvent.click(await screen.findByTestId('audit-baselines-table-sort-updated'));
    expect(names()).toEqual(['Windows CIS L1', 'All servers', 'Mac laptops']);
    await userEvent.click(screen.getByTestId('audit-baselines-table-sort-updated'));
    expect(names()).toEqual(['Mac laptops', 'All servers', 'Windows CIS L1']);
    expect(window.location.hash).toBe('#baselines&sort=updated.desc');
  });

  it('finds the baselines of an organization by its name when all are in view', async () => {
    orgStoreState.currentOrgId = null;
    window.location.hash = '#baselines&q=acme';
    render(<BaselineList />);
    await waitFor(() => expect(names()).toEqual(['All servers']));
    expect(screen.getByRole('textbox', { name: 'Search name or organization' })).toHaveValue('acme');
  });

  it('says that nothing matches, not that there are none, and clears the search', async () => {
    window.location.hash = '#baselines&q=nothing-like-this';
    render(<BaselineList />);
    expect(await screen.findByTestId('audit-baselines-no-match')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Search name' })).toBeInTheDocument();
    expect(screen.queryByTestId('audit-baselines-empty')).toBeNull();
    await userEvent.click(screen.getByTestId('audit-baselines-no-match-clear-filters'));
    expect(names()).toHaveLength(3);
  });

  it('says so when a filter hides the baseline just created, and shows it once the filter is cleared', async () => {
    store();
    window.location.hash = '#baselines&os=linux';
    render(<BaselineList />);
    await userEvent.click(await screen.findByRole('button', { name: 'New Baseline' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Front desk' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByTestId('audit-baselines-hidden')).toHaveTextContent('“Front desk” is not in the list');
    expect(screen.getByText('1 of 3 baselines')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('audit-baselines-hidden-clear'));
    expect(names()).toContain('Front desk');
    expect(screen.queryByTestId('audit-baselines-hidden')).toBeNull();
    // Filtered on purpose afterwards: nothing to say.
    fireEvent.change(screen.getByTestId('audit-baselines-filter-state'), { target: { value: 'inactive' } });
    expect(screen.queryByTestId('audit-baselines-hidden')).toBeNull();
  });

  it('says so when a baseline that was switched off leaves the list of active ones', async () => {
    store();
    window.location.hash = '#baselines&state=active&q=cis';
    render(<BaselineList />);
    await userEvent.click(await screen.findByRole('button', { name: 'Active' }));
    expect(await screen.findByTestId('audit-baselines-hidden')).toHaveTextContent('“Windows CIS L1” is not in the list');
    expect(screen.getByText('0 of 2 baselines')).toBeInTheDocument();
  });

  // The second is a name every object has: `in` would take it for a column.
  it.each(['removed', 'hasOwnProperty'])('a link with an order this list does not have (%s) shows the rows as the server sent them', async (key) => {
    window.location.hash = `#baselines&sort=${key}.asc`;
    render(<BaselineList />);
    await waitFor(() => expect(names()).toEqual(['Windows CIS L1', 'Mac laptops', 'All servers']));
    expect(screen.getAllByRole('columnheader').every((head) => (head.getAttribute('aria-sort') ?? 'none') === 'none')).toBe(true);
  });
});
