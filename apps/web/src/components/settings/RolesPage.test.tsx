import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import RolesPage from './RolesPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // orgStore registers an orgId provider at module load.
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign(
    (selector: (s: { user: { permissions: { resource: string; action: string }[] } }) => unknown) =>
      selector({ user: { permissions: [{ resource: '*', action: '*' }] } }),
    { getState: () => ({ tokens: null }) },
  ),
}));
const navigateTo = vi.fn();
vi.mock('@/lib/navigation', () => ({ navigateTo: (...args: unknown[]) => navigateTo(...args) }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

// Each test dictates the current header org scope and the JWT scope.
const orgScopeMock = vi.fn(() => ({ ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null }) as unknown);
vi.mock('@/hooks/useOrgScope', () => ({
  getOrgScope: () => orgScopeMock(),
  useOrgScope: () => orgScopeMock(),
}));
type Claims = { scope: string; partnerId: string | null; orgId: string | null };
const jwtClaimsMock = vi.fn((): Claims => ({ scope: 'partner', partnerId: 'p-1', orgId: null }));
// Resolved by default; a test can return { status: 'unresolved' } for the cold-load window.
const jwtStateMock = vi.fn((): unknown => ({ status: 'resolved', claims: jwtClaimsMock() }));
vi.mock('@/lib/authScope', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authScope')>()),
  getJwtClaims: () => jwtClaimsMock(),
  useJwtClaims: () => jwtStateMock(),
}));

const fetchMock = vi.mocked(fetchWithAuth);

const json = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({ ok, status, statusText: ok ? 'OK' : 'ERR', json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('RolesPage — access control on the roles list', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders the access-denied state (not the retryable error) on a 403', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/roles') return json({ error: 'forbidden' }, false, 403);
      return json({}, false, 404);
    });
    render(<RolesPage />);

    await waitFor(() => expect(screen.getByTestId('access-denied')).toBeInTheDocument());
    expect(screen.getByText('Access denied')).toBeInTheDocument();
    expect(screen.getByText("You don't have permission to manage roles.")).toBeInTheDocument();
    // A 403 must NOT offer a misleading "Try again" retry.
    expect(screen.queryByText('Try again')).not.toBeInTheDocument();
  });

  it('renders the retryable error (with Try again) on a non-403 load failure', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/roles') return json({}, false, 500);
      return json({}, false, 404);
    });
    render(<RolesPage />);

    await waitFor(() => expect(screen.getByText('Try again')).toBeInTheDocument());
    expect(screen.queryByTestId('access-denied')).not.toBeInTheDocument();
  });

  it('renders the roles list on a successful load', async () => {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/roles') {
        return json({ data: [{ id: 'r1', name: 'Partner Admin', description: null, scope: 'partner', isSystem: true, userCount: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' }] });
      }
      if (input === '/permissions/catalog') return json({ permissions: [], resourceLabels: {}, actionLabels: {} });
      return json({}, false, 404);
    });
    render(<RolesPage />);

    await waitFor(() => expect(screen.getByText('Partner Admin')).toBeInTheDocument());
    expect(screen.queryByTestId('access-denied')).not.toBeInTheDocument();
  });
});

// #8370: the owner axis is an explicit choice in the Create Role dialog
// (default partner) instead of being read silently from the header org.
describe('RolesPage — explicit role scope on create (#8370)', () => {
  const orgA: Organization = { id: 'org-aaaa', partnerId: 'p-1', name: 'Acme Corp', status: 'active', createdAt: '2026-01-01T00:00:00Z' };
  const orgB: Organization = { id: 'org-bbbb', partnerId: 'p-1', name: 'Beta Inc', status: 'active', createdAt: '2026-01-01T00:00:00Z' };
  const focused = { ready: true, status: 'resolved', scope: 'org', orgId: 'org-aaaa', org: null, error: null };
  const fleet = { ready: true, status: 'resolved', scope: 'all', orgId: null, org: null, error: null };
  const role = (id: string, name: string, scope: 'partner' | 'organization') =>
    ({ id, name, description: null, scope, isSystem: false, userCount: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01' });

  beforeEach(() => {
    vi.clearAllMocks();
    jwtClaimsMock.mockReturnValue({ scope: 'partner', partnerId: 'p-1', orgId: null });
    jwtStateMock.mockImplementation(() => ({ status: 'resolved', claims: jwtClaimsMock() }));
    useOrgStore.setState({ currentOrgId: 'org-aaaa', allOrgs: false, organizations: [orgA, orgB], organizationsLoaded: true, error: null });
  });

  // Opens the create modal and names the role; resolves once the permission
  // catalog has loaded (the submit button gates on it).
  async function openCreate(roles: unknown[] = []) {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input === '/roles' && init?.method === 'POST') {
        return json({ id: 'new', name: 'Ops', scope: 'partner', isSystem: false, parentRoleId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' }, true, 201);
      }
      if (input === '/roles') return json({ data: roles });
      if (input === '/permissions/catalog') return json({ permissions: [], resourceLabels: {}, actionLabels: {} });
      return json({}, false, 404);
    });

    render(<RolesPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create Role' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Create Role' }));
    const nameInput = await screen.findByPlaceholderText('e.g., Technician');
    fireEvent.change(nameInput, { target: { value: 'Ops' } });
    await waitFor(() => expect(screen.queryByText('Loading permissions...')).not.toBeInTheDocument());
  }

  const submitButton = () =>
    screen.getAllByRole('button', { name: 'Create Role' }).find((b) => (b as HTMLButtonElement).type === 'submit')!;

  async function submitAndCaptureBody(): Promise<Record<string, unknown>> {
    await waitFor(() => expect(submitButton()).toBeEnabled());
    fireEvent.click(submitButton());
    const post = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u, i]) => u === '/roles' && (i as RequestInit | undefined)?.method === 'POST');
      expect(call).toBeTruthy();
      return call!;
    });
    return JSON.parse((post[1] as RequestInit).body as string);
  }

  it('defaults to a partner role even with an org selected in the header', async () => {
    orgScopeMock.mockReturnValue(focused);
    await openCreate();

    expect(screen.getByTestId('role-owner-partner')).toBeChecked();
    const body = await submitAndCaptureBody();
    expect(body.ownerScope).toBe('partner');
    expect(body).not.toHaveProperty('orgId');
  });

  it('creates an org role for the header org when Organization is chosen, naming the org', async () => {
    orgScopeMock.mockReturnValue(focused);
    await openCreate();

    fireEvent.click(screen.getByTestId('role-owner-org'));
    expect(screen.queryByTestId('role-owner-org-picker')).toBeNull();
    expect(screen.getByTestId('role-owner-org-name')).toHaveTextContent('Acme Corp');
    const body = await submitAndCaptureBody();
    expect(body).toMatchObject({ ownerScope: 'organization', orgId: 'org-aaaa' });
  });

  it('in the All-organizations view, requires picking the org before an org role can be created', async () => {
    orgScopeMock.mockReturnValue(fleet);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    await openCreate();

    expect(screen.queryByTestId('role-owner-org-picker')).toBeNull();
    fireEvent.click(screen.getByTestId('role-owner-org'));
    const picker = screen.getByTestId('role-owner-org-picker') as HTMLSelectElement;
    expect(submitButton()).toBeDisabled();

    fireEvent.change(picker, { target: { value: 'org-bbbb' } });
    const body = await submitAndCaptureBody();
    expect(body).toMatchObject({ ownerScope: 'organization', orgId: 'org-bbbb' });
  });

  it('offers only parent roles on the chosen axis', async () => {
    orgScopeMock.mockReturnValue(focused);
    await openCreate([role('pr-1', 'Partner Tech', 'partner'), role('or-1', 'Org Tech', 'organization')]);

    const parentOptions = () =>
      Array.from((screen.getByLabelText('Inherit From (Parent Role)') as HTMLSelectElement).options).map((o) => o.textContent);
    expect(parentOptions()).toContain('Partner Tech');
    expect(parentOptions()).not.toContain('Org Tech');

    fireEvent.click(screen.getByTestId('role-owner-org'));
    expect(parentOptions()).toContain('Org Tech');
    expect(parentOptions()).not.toContain('Partner Tech');
  });

  it('guards an Enter-key/programmatic submit with no org picked: inline error, no request', async () => {
    orgScopeMock.mockReturnValue(fleet);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    await openCreate();

    fireEvent.click(screen.getByTestId('role-owner-org'));
    expect(screen.getByTestId('role-owner-org-required')).toBeInTheDocument();
    fireEvent.submit(screen.getByTestId('role-owner').closest('form')!);

    expect(await screen.findByText('Select an organization', { selector: 'div' })).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u, i]) => u === '/roles' && (i as RequestInit | undefined)?.method === 'POST')).toBe(false);
  });

  it('clears a parent role from the other axis when the scope changes', async () => {
    orgScopeMock.mockReturnValue(focused);
    await openCreate([role('pr-1', 'Partner Tech', 'partner'), role('or-1', 'Org Tech', 'organization')]);

    const parent = screen.getByLabelText('Inherit From (Parent Role)') as HTMLSelectElement;
    fireEvent.change(parent, { target: { value: 'pr-1' } });
    expect(parent.value).toBe('pr-1');
    fireEvent.click(screen.getByTestId('role-owner-org'));
    expect(parent.value).toBe('');

    const body = await submitAndCaptureBody();
    expect(body).toMatchObject({ ownerScope: 'organization', parentRoleId: null });
  });

  it('resets the scope and the fleet org pick when the dialog is reopened', async () => {
    orgScopeMock.mockReturnValue(fleet);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    await openCreate();

    fireEvent.click(screen.getByTestId('role-owner-org'));
    fireEvent.change(screen.getByTestId('role-owner-org-picker'), { target: { value: 'org-bbbb' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create Role' }));

    expect(await screen.findByTestId('role-owner-partner')).toBeChecked();
    fireEvent.click(screen.getByTestId('role-owner-org'));
    expect((screen.getByTestId('role-owner-org-picker') as HTMLSelectElement).value).toBe('');
  });

  it('keeps Create disabled until the session token has resolved', async () => {
    jwtStateMock.mockImplementation(() => ({ status: 'unresolved' }));
    orgScopeMock.mockReturnValue(focused);
    await openCreate();

    expect(screen.queryByTestId('role-owner')).toBeNull();
    expect(submitButton()).toBeDisabled();
  });

  it('does not show the scope selector or send owner fields when editing', async () => {
    orgScopeMock.mockReturnValue(focused);
    const existing = role('pr-1', 'Partner Tech', 'partner');
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input === '/roles/pr-1' && init?.method === 'PATCH') return json({ ...existing });
      if (input === '/roles/pr-1') return json({ ...existing, permissions: [] });
      if (input === '/roles') return json({ data: [existing] });
      if (input === '/permissions/catalog') return json({ permissions: [], resourceLabels: {}, actionLabels: {} });
      return json({}, false, 404);
    });
    render(<RolesPage />);
    await waitFor(() => expect(screen.getByText('Partner Tech')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const save = await screen.findByRole('button', { name: 'Save Changes' });

    expect(screen.queryByTestId('role-owner')).toBeNull();
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    const patch = await waitFor(() => {
      const call = fetchMock.mock.calls.find(([u, i]) => u === '/roles/pr-1' && (i as RequestInit | undefined)?.method === 'PATCH');
      expect(call).toBeTruthy();
      return call!;
    });
    const body = JSON.parse((patch[1] as RequestInit).body as string);
    expect(body).not.toHaveProperty('ownerScope');
    expect(body).not.toHaveProperty('orgId');
  });

  it('shows no scope selector to an organization-scope user and sends no owner fields', async () => {
    jwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'org-aaaa' });
    orgScopeMock.mockReturnValue(focused);
    await openCreate();

    expect(screen.queryByTestId('role-owner')).toBeNull();
    const body = await submitAndCaptureBody();
    expect(body).not.toHaveProperty('ownerScope');
    expect(body).not.toHaveProperty('orgId');
  });
});

describe('RolesPage — create/clone dialogs (#9603)', () => {
  beforeEach(() => vi.clearAllMocks());

  const ADMIN = { id: 'admin-id', name: 'Admin', description: 'Can execute scripts', scope: 'organization', isSystem: false, userCount: 0, parentRoleId: null, createdAt: '2026-01-01', updatedAt: '2026-01-01' };

  function seed() {
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/roles') return json({ data: [ADMIN] });
      if (input === '/permissions/catalog') {
        return json({ permissions: [{ resource: 'devices', action: 'read' }], resourceLabels: { devices: 'Devices' }, actionLabels: { read: 'Read' } });
      }
      if (input === `/roles/${ADMIN.id}/effective-permissions`) {
        return json({ permissions: [{ resource: 'devices', action: 'read', inherited: false }] });
      }
      if (input === `/roles/${ADMIN.id}`) return json({ ...ADMIN, permissions: [{ resource: 'devices', action: 'read' }] });
      return json({}, false, 404);
    });
  }

  it('Create: picking a parent loads its effective permissions into the matrix', async () => {
    seed();
    render(<RolesPage />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Create Role' }).length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByRole('button', { name: 'Create Role' })[0]);
    const select = await screen.findByLabelText('Inherit From (Parent Role)');
    fireEvent.change(select, { target: { value: ADMIN.id } });

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => u === `/roles/${ADMIN.id}/effective-permissions`)).toBe(true),
    );
    // The matrix actually renders the parent's permission as inherited.
    await waitFor(() => expect(document.querySelector('[title="Inherited"]')).not.toBeNull());

    // Switching back to no parent clears the inherited marks.
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(document.querySelector('[title="Inherited"]')).toBeNull());
  });

  it('Clone: description is pre-filled with a localized "Copy of <name>"', async () => {
    seed();
    render(<RolesPage />);
    await screen.findByText('Admin');
    fireEvent.click(screen.getByRole('button', { name: /clone/i }));
    const desc = (await screen.findByLabelText('Description')) as HTMLTextAreaElement;
    await waitFor(() => expect(desc.value).toBe('Copy of Admin'));
  });

  it('Clone: the POST body carries the (edited) description', async () => {
    seed();
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input === `/roles/${ADMIN.id}/clone`) return json({ ...ADMIN, id: 'c1', name: 'Dup' }, true, 201);
      if (input === '/roles') return json({ data: [ADMIN] });
      if (input === '/permissions/catalog') {
        return json({ permissions: [{ resource: 'devices', action: 'read' }], resourceLabels: { devices: 'Devices' }, actionLabels: { read: 'Read' } });
      }
      if (input === `/roles/${ADMIN.id}`) return json({ ...ADMIN, permissions: [{ resource: 'devices', action: 'read' }] });
      return json({}, false, 404);
    });
    render(<RolesPage />);
    await screen.findByText('Admin');
    fireEvent.click(screen.getByRole('button', { name: /clone/i }));
    const desc = (await screen.findByLabelText('Description')) as HTMLTextAreaElement;
    await waitFor(() => expect(desc.value).toBe('Copy of Admin'));
    fireEvent.change(screen.getByPlaceholderText('e.g., Technician'), { target: { value: 'Dup' } });
    fireEvent.change(desc, { target: { value: 'My own text' } });
    const submit = await waitFor(() => {
      const b = screen.getByRole('button', { name: 'Clone Role' });
      expect(b).toBeEnabled();
      return b;
    });
    fireEvent.click(submit);
    const post = await waitFor(() => {
      const c = fetchMock.mock.calls.find(([u]) => u === `/roles/${ADMIN.id}/clone`);
      expect(c).toBeTruthy();
      return c!;
    });
    expect(JSON.parse((post[1] as RequestInit).body as string)).toEqual({ name: 'Dup', description: 'My own text' });
  });
});

describe('RolesPage: inherited permissions that were not read', () => {
  const role = (id: string, name: string, parentRoleId: string | null) => ({ id, name, description: '', scope: 'organization', isSystem: false, userCount: 0, parentRoleId, createdAt: '2026-01-01', updatedAt: '2026-01-01' });
  const PARENT = role('parent-id', 'Base', null);
  const CHILD = role('child-id', 'Child', 'parent-id');
  let answer: () => Promise<Response>;

  beforeEach(() => {
    vi.clearAllMocks();
    answer = async () => json({ error: 'Boom' }, false, 500);
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/roles') return json({ data: [PARENT, CHILD] });
      if (input === '/permissions/catalog') {
        return json({ permissions: [{ resource: 'devices', action: 'read' }], resourceLabels: { devices: 'Devices' }, actionLabels: { read: 'Read' } });
      }
      if (input.endsWith('/effective-permissions')) return answer();
      if (input === '/roles/child-id') return json({ ...CHILD, permissions: [] });
      return json({}, false, 404);
    });
  });

  const expectNoMatrix = async () => {
    expect(await screen.findByTestId('role-inherited-load-error')).toBeInTheDocument();
    expect(document.querySelector('td input[type="checkbox"]')).toBeNull();
  };
  const retryShowsThem = async () => {
    answer = async () => json({ permissions: [{ resource: 'devices', action: 'read', inherited: true }] });
    fireEvent.click(screen.getByTestId('role-inherited-load-error-retry'));
    await waitFor(() => expect(document.querySelector('[title="Inherited"]')).not.toBeNull());
    expect(screen.queryByTestId('role-inherited-load-error')).toBeNull();
  };

  it.each([
    ['a refused answer', async () => json({ error: 'Boom' }, false, 500)],
    ['a network error', async () => { throw new Error('down'); }],
    ['an answer without the list', async () => json({})],
  ])('Edit, %s: an error with Retry in place of the boxes, and no Save', async (_name, fail) => {
    answer = fail;
    render(<RolesPage />);
    await screen.findByText('Child');
    const edits = screen.getAllByRole('button', { name: /edit/i });
    fireEvent.click(edits[edits.length - 1]!);
    await expectNoMatrix();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
    await retryShowsThem();
    expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
  });

  it('a newly picked parent: the same', async () => {
    render(<RolesPage />);
    await screen.findByText('Child');
    fireEvent.click(screen.getAllByRole('button', { name: 'Create Role' })[0]!);
    const select = await screen.findByLabelText('Inherit From (Parent Role)');
    fireEvent.change(select, { target: { value: PARENT.id } });
    await expectNoMatrix();
    await retryShowsThem();

    // Without a parent there is nothing inherited to read.
    answer = async () => json({}, false, 500);
    fireEvent.change(select, { target: { value: CHILD.id } });
    await expectNoMatrix();
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(screen.queryByTestId('role-inherited-load-error')).toBeNull());
    expect(document.querySelector('td input[type="checkbox"]')).not.toBeNull();
  });

  it.each(['edit', 'clone'])('Create during a slow %s starts empty, and the late answer changes nothing', async (action) => {
    let arrive!: (r: Response) => void;
    answer = () => new Promise((resolve) => { arrive = resolve; });
    render(<RolesPage />);
    await screen.findByText('Child');
    const buttons = screen.getAllByRole('button', { name: new RegExp(action, 'i') });
    fireEvent.click(buttons[buttons.length - 1]!);
    await waitFor(() => expect(arrive).toBeDefined());
    fireEvent.click(screen.getAllByRole('button', { name: 'Create Role' })[0]!);
    await screen.findByLabelText('Inherit From (Parent Role)');
    await waitFor(() => expect(document.querySelector('td input[type="checkbox"]')).not.toBeNull());

    arrive(json({ permissions: [{ resource: 'devices', action: 'read', inherited: true }] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector('[title="Inherited"]')).toBeNull();
    expect(document.querySelector('td input[type="checkbox"]')).not.toBeNull();
  });
});
