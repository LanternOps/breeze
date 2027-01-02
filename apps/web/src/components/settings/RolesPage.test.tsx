import { act as reactAct, cleanup, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/lib/i18n';
import de from '@/locales/de-DE/settings.json';
import RolesPage from './RolesPage';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore, type Organization } from '../../stores/orgStore';
import { showToast } from '../shared/Toast';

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
const applyOrgSwitch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch }));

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

/** The row of a role in the table (the phone cards draw it a second time). */
const roleRow = async (name: string) =>
  (await waitFor(() => within(screen.getByTestId('roles-list-table')).getByRole('button', { name }))).closest<HTMLElement>('tr')!;
/** An action of a role: the button in its row, or the entry in its menu. */
async function act(name: string, action: 'Edit' | 'Clone') {
  const row = await roleRow(name);
  const inline = within(row).queryByRole('button', { name: `${action}: ${name}` });
  if (inline) return fireEvent.click(inline);
  fireEvent.click(within(row).getByRole('button', { name: `Actions for ${name}` }));
  fireEvent.click(await screen.findByRole('menuitem', { name: action }));
}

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

    await screen.findAllByText('Partner Admin');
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

  const LISTED = /Roles of an organization are listed only while that organization is selected\./;

  it('says in the All-organizations view why the roles of an organization are missing', async () => {
    orgScopeMock.mockReturnValue(fleet);
    await openCreate();
    expect(screen.getByText(LISTED)).toBeInTheDocument();
  });

  it('does not say it with an organization selected, nor to a person of one organization', async () => {
    orgScopeMock.mockReturnValue(focused);
    await openCreate();
    expect(screen.queryByText(LISTED)).toBeNull();
    cleanup();
    orgScopeMock.mockReturnValue(fleet);
    jwtClaimsMock.mockReturnValue({ scope: 'organization', partnerId: null, orgId: 'org-aaaa' });
    await openCreate();
    expect(screen.queryByText(LISTED)).toBeNull();
  });

  it('offers to open the organization whose new role is not in the list', async () => {
    orgScopeMock.mockReturnValue(fleet);
    useOrgStore.setState({ currentOrgId: null, allOrgs: true });
    await openCreate();
    fireEvent.click(screen.getByTestId('role-owner-org'));
    fireEvent.change(screen.getByTestId('role-owner-org-picker'), { target: { value: 'org-bbbb' } });
    await submitAndCaptureBody();

    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    const toast = vi.mocked(showToast).mock.calls[0]![0];
    expect(toast).toMatchObject({
      type: 'success',
      message: 'Role "Ops" created for Beta Inc. It is listed there, not here.',
      action: { label: 'Open this organization' },
    });
    expect(applyOrgSwitch).not.toHaveBeenCalled();
    toast.action!.onClick();
    expect(applyOrgSwitch).toHaveBeenCalledWith('org-bbbb', 'Switched to Beta Inc', '/settings/roles');
  });

  it('closes the window before the list is read again, so a way off the page asks about nothing', async () => {
    orgScopeMock.mockReturnValue(focused);
    await openCreate();
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((input, init) => (input === '/roles' && !init?.method ? new Promise(() => {}) : answer(input, init)));
    await submitAndCaptureBody();
    await waitFor(() => expect(showToast).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByPlaceholderText('e.g., Technician')).toBeNull());
  });

  it.each([
    ['a partner role', fleet, false],
    ['a role of the selected organization', focused, true],
  ])('only says "created" for %s, which is in the list', async (_title, scope, ofOrganization) => {
    orgScopeMock.mockReturnValue(scope);
    await openCreate();
    if (ofOrganization) fireEvent.click(screen.getByTestId('role-owner-org'));
    await submitAndCaptureBody();
    await waitFor(() => expect(showToast).toHaveBeenCalledWith({ message: 'Role "Ops" created', type: 'success' }));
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
    await act('Partner Tech', 'Edit');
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
    await act('Admin', 'Clone');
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
    await act('Admin', 'Clone');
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

describe('RolesPage — a clone and its parent', () => {
  beforeEach(() => vi.clearAllMocks());

  const base = { description: null, scope: 'organization', isSystem: false, userCount: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
  const PARENT = { ...base, id: 'parent', name: 'Base', parentRoleId: null };
  const CHILD = { ...base, id: 'child', name: 'Child', parentRoleId: 'parent' };

  async function cloneChild(answer: Record<string, unknown>, own: Array<{ resource: string; action: string }> = [], edit?: () => void) {
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input === '/roles/child/clone') return json({ ...CHILD, id: 'copy', name: 'Dup', permissions: [], ...answer }, true, 201);
      if (init?.method === 'PATCH') return json({});
      if (input === '/roles') return json({ data: [CHILD, PARENT] });
      if (input === '/permissions/catalog') {
        return json({ permissions: [{ resource: 'devices', action: 'read' }], resourceLabels: { devices: 'Devices' }, actionLabels: { read: 'Read' } });
      }
      if (input === '/roles/child/effective-permissions') {
        return json({ permissions: [{ resource: 'devices', action: 'read', inherited: true, sourceRoleId: 'parent', sourceRoleName: 'Base' }].filter(() => own.length === 0) });
      }
      if (input === '/roles/child') return json({ ...CHILD, permissions: own });
      return json({}, false, 404);
    });
    render(<RolesPage />);
    await act('Child', 'Clone');
    fireEvent.change(await screen.findByPlaceholderText('e.g., Technician'), { target: { value: 'Dup' } });
    edit?.();
    const submit = await waitFor(() => {
      const button = screen.getByRole('button', { name: 'Clone Role' });
      expect(button).toBeEnabled();
      return button;
    });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByPlaceholderText('e.g., Technician')).toBeNull());
  }

  it('says "cloned" when the server kept the parent', async () => {
    await cloneChild({ parentRoleId: 'parent', parentRoleOmitted: false, missingPermissions: [] });
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(screen.queryByTestId('role-clone-notice')).toBeNull();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('names the permissions the clone lacks when the server could not keep the parent', async () => {
    await cloneChild({ parentRoleId: null, parentRoleOmitted: true, missingPermissions: [{ resource: 'devices', action: 'read' }] });
    const notice = await screen.findByTestId('role-clone-notice');
    expect(notice).toHaveTextContent('Dup');
    expect(notice).toHaveTextContent('Devices: Read');
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
  });

  it('counts a permission of its own that was unticked in the clone as missing', async () => {
    await cloneChild({ parentRoleId: null, parentRoleOmitted: true, missingPermissions: [] }, [{ resource: 'devices', action: 'read' }], () => {
      fireEvent.click(screen.getAllByRole('checkbox').find((box) => (box as HTMLInputElement).checked)!);
    });
    expect(await screen.findByTestId('role-clone-notice')).toHaveTextContent('Devices: Read');
  });
});

describe('RolesPage — a clone with changes', () => {
  beforeEach(() => vi.clearAllMocks());

  const base = { description: null, isSystem: false, userCount: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
  const PARENT = { ...base, id: 'parent', name: 'Base', scope: 'organization', parentRoleId: null };
  const OTHER = { ...base, id: 'other', name: 'Other', scope: 'organization', parentRoleId: null };
  const PARTNER = { ...base, id: 'partner', name: 'Partner Tech', scope: 'partner', parentRoleId: null };
  const CHILD = { ...base, id: 'child', name: 'Child', scope: 'organization', parentRoleId: 'parent' };

  async function openClone(followUp: () => Response = () => json({})) {
    let copied = false;
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (input === '/roles/child/clone') {
        copied = true;
        return json({ ...CHILD, id: 'copy', name: 'Dup', permissions: [], parentRoleOmitted: false, missingPermissions: [] }, true, 201);
      }
      if (init?.method === 'PATCH') return followUp();
      if (input === '/roles') return json({ data: [CHILD, PARENT, OTHER, PARTNER, ...(copied ? [{ ...CHILD, id: 'copy', name: 'Dup' }] : [])] });
      if (input === '/permissions/catalog') {
        return json({ permissions: [{ resource: 'devices', action: 'read' }], resourceLabels: { devices: 'Devices' }, actionLabels: { read: 'Read' } });
      }
      if (input.endsWith('/effective-permissions')) return json({ permissions: [] });
      if (input === '/roles/child') return json({ ...CHILD, permissions: [] });
      return json({}, false, 404);
    });
    render(<RolesPage />);
    await act('Child', 'Clone');
    fireEvent.change(await screen.findByPlaceholderText('e.g., Technician'), { target: { value: 'Dup' } });
  }

  const parentSelect = () => screen.getByLabelText('Inherit From (Parent Role)') as HTMLSelectElement;
  async function submit() {
    const button = screen.getByRole('button', { name: 'Clone Role' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
  }
  const bodies = (method: string) => fetchMock.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === method)
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));

  it.each([['other', 'other'], ['', null]])('sends the chosen parent "%s" with the clone, in one request', async (value, sent) => {
    await openClone();
    fireEvent.change(parentSelect(), { target: { value } });
    await submit();
    await waitFor(() => expect(screen.queryByPlaceholderText('e.g., Technician')).toBeNull());
    expect(bodies('POST')).toEqual([expect.objectContaining({ name: 'Dup', parentRoleId: sent })]);
    expect(bodies('PATCH')).toEqual([]);
  });

  it('offers only parents on the axis of the role', async () => {
    await openClone();
    expect(Array.from(parentSelect().options).map((o) => o.value)).toEqual(['', 'parent', 'other']);
  });

  it('a failed second request leaves the copy in the list, closes the window and says what is missing', async () => {
    await openClone(() => json({ error: 'nope' }, false, 500));
    await waitFor(() => expect(document.querySelector('table input[type="checkbox"]')).not.toBeNull());
    fireEvent.click(document.querySelector('table input[type="checkbox"]')!);
    await submit();
    expect(await roleRow('Dup')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText('e.g., Technician')).toBeNull();
    expect(screen.getByText(/Role cloned, but applying the edited permissions failed/)).toBeInTheDocument();
    expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
    expect(bodies('PATCH')[0]).not.toHaveProperty('parentRoleId');
  });
});

describe('RolesPage — the inherited permissions could not be read', () => {
  beforeEach(() => vi.clearAllMocks());

  const base = { description: null, scope: 'organization', isSystem: false, userCount: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
  const PARENT = { ...base, id: 'parent', name: 'Base', parentRoleId: null };
  const CHILD = { ...base, id: 'child', name: 'Child', parentRoleId: 'parent' };
  const GRANT = { resource: 'devices', action: 'read', inherited: true, sourceRoleId: 'parent', sourceRoleName: 'Base' };
  let readable: boolean;

  function seed(failure: () => Response | Promise<Response> = () => json({}, false, 500)) {
    readable = false;
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      if (init?.method) return json({ ...CHILD, id: 'copy', name: 'Dup', permissions: [], parentRoleId: 'parent', parentRoleOmitted: false, missingPermissions: [] }, true, 201);
      if (input === '/roles') return json({ data: [CHILD, PARENT] });
      if (input === '/permissions/catalog') {
        return json({ permissions: [{ resource: 'devices', action: 'read' }], resourceLabels: { devices: 'Devices' }, actionLabels: { read: 'Read' } });
      }
      if (input.endsWith('/effective-permissions')) return readable ? json({ permissions: [GRANT] }) : failure();
      if (input === '/roles/child') return json({ ...CHILD, permissions: [] });
      return json({}, false, 404);
    });
  }

  const written = () => fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method);

  async function open(action: 'Edit' | 'Clone' | 'Create Role') {
    render(<RolesPage />);
    if (action === 'Create Role') fireEvent.click(await screen.findByRole('button', { name: action }));
    else await act('Child', action);
    const name = await screen.findByPlaceholderText('e.g., Technician');
    fireEvent.change(name, { target: { value: 'Dup' } });
    return name;
  }

  it.each([
    ['Clone', 'Clone Role'],
    ['Edit', 'Save Changes'],
  ] as const)('%s: shows the error with Retry in place of the permissions and submits nothing until they were read', async (action, submitLabel) => {
    seed();
    const name = await open(action);
    await screen.findByTestId('role-inherited-error');
    expect(document.querySelector('table input[type="checkbox"]')).toBeNull();
    expect(screen.getByRole('button', { name: submitLabel })).toBeDisabled();
    fireEvent.submit(name.closest('form')!);
    expect(written()).toBe(false);

    readable = true;
    fireEvent.click(screen.getByTestId('role-inherited-error-retry'));
    await waitFor(() => expect(document.querySelector('[title="Inherited"]')).not.toBeNull());
    expect(screen.queryByTestId('role-inherited-error')).toBeNull();
    // What was typed is still there.
    expect(name).toHaveValue('Dup');
    fireEvent.click(screen.getByRole('button', { name: submitLabel }));
    await waitFor(() => expect(written()).toBe(true));
  });

  it('an answer without the list is a failed read, not "nothing inherited"', async () => {
    seed(() => json({ data: [] }));
    await open('Clone');
    expect(await screen.findByTestId('role-inherited-error')).toBeInTheDocument();
  });

  it('says so for a parent picked in the window, and is done with it when no parent is picked', async () => {
    seed();
    await open('Create Role');
    const select = screen.getByLabelText('Inherit From (Parent Role)');
    fireEvent.change(select, { target: { value: 'parent' } });
    await screen.findByTestId('role-inherited-error');
    fireEvent.change(select, { target: { value: '' } });
    expect(screen.queryByTestId('role-inherited-error')).toBeNull();
    await waitFor(() => expect(document.querySelector('table input[type="checkbox"]')).not.toBeNull());
  });

  it('submits nothing while the read is on its way', async () => {
    seed(() => new Promise(() => {}));
    const name = await open('Clone');
    expect(screen.getByRole('button', { name: 'Clone Role' })).toBeDisabled();
    fireEvent.submit(name.closest('form')!);
    expect(written()).toBe(false);
  });
});

describe('RolesPage — the users of a role', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows a failed read in the window with Retry, never "no users"', async () => {
    let usersOk = false;
    fetchMock.mockImplementation(async (input: string) => {
      if (input === '/roles') return json({ data: [{ id: 'r1', name: 'Ops', description: null, scope: 'organization', isSystem: false, userCount: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01' }] });
      if (input === '/roles/r1/users') {
        return usersOk ? json({ data: [{ id: 'u1', name: 'Sam Example', email: 'sam@example.com', status: 'active' }] }) : json({}, false, 500);
      }
      return json({}, false, 404);
    });
    render(<RolesPage />);
    fireEvent.click(within(await roleRow('Ops')).getByRole('button', { name: '1 user: Ops' }));

    expect(await screen.findByTestId('role-users-error')).toBeInTheDocument();
    expect(screen.queryByText('No users are assigned to this role')).toBeNull();
    expect(screen.queryByText(/0 user/)).toBeNull();

    usersOk = true;
    fireEvent.click(screen.getByTestId('role-users-error-retry'));
    expect(await screen.findByText('Sam Example')).toBeInTheDocument();
    expect(screen.queryByTestId('role-users-error')).toBeNull();
  });
});

describe('RolesPage: the words of a failed read', () => {
  beforeEach(() => vi.clearAllMocks());

  it('follows the language that arrives after the failure', async () => {
    fetchMock.mockResolvedValue(json({}, false, 500));
    render(<RolesPage />);
    expect(await screen.findByText('Failed to fetch roles')).toBeInTheDocument();
    i18n.addResourceBundle('de-DE', 'settings', de);
    await reactAct(async () => { await i18n.changeLanguage('de-DE'); });
    expect(screen.queryByText('Failed to fetch roles')).toBeNull();
    expect(screen.getByText(de.rolesPage.failedToFetchRoles)).toBeInTheDocument();
    await reactAct(async () => { await i18n.changeLanguage('en'); });
  });

  it('shows no technical text when the answer is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('<!doctype html>', { status: 200 }));
    render(<RolesPage />);
    expect(await screen.findByText('Received an invalid response from the server.', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/Unexpected token/)).toBeNull();
  });
});
