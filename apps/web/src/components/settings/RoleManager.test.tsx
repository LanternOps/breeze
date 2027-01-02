import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import RoleManager, { DeleteRoleModal, PermissionMatrix, RoleFormModal, RoleUsersModal, type PermissionCatalog, type Permission, type Role } from './RoleManager';
import { fetchWithAuth } from '../../stores/auth';
import { leavingAsks } from '@/__tests__/leavingAsks';

vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  // RoleFormModal's owner-scope hooks (#8370) read the JWT claims (an opaque
  // token decodes to no scope, so no selector) and the org store, which
  // registers an orgId provider at module load.
  useAuthStore: Object.assign(
    (selector: (s: { tokens: { accessToken: string } }) => unknown) => selector({ tokens: { accessToken: 'test-token' } }),
    { getState: () => ({ tokens: { accessToken: 'test-token' } }) }
  ),
  registerOrgIdProvider: vi.fn()
}));

const navigateToMock = vi.fn();
vi.mock('@/lib/navigation', () => ({
  navigateTo: (...args: unknown[]) => navigateToMock(...args)
}));

const fetchWithAuthMock = vi.mocked(fetchWithAuth);

const makeJsonResponse = (payload: unknown, ok = true, status = ok ? 200 : 500): Response =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'ERROR',
    json: vi.fn().mockResolvedValue(payload)
  }) as unknown as Response;

// A small, representative catalog matching the shape of what the API returns.
// Includes the asymmetric edge cases that issue #801 exposed:
//   - `alerts` has `acknowledge` (unique to that resource)
//   - `remote` has only `access` (single-cell row)
//   - actions vary across resources (sparse matrix)
const sampleCatalog: PermissionCatalog = {
  permissions: [
    { resource: 'devices', action: 'read' },
    { resource: 'devices', action: 'write' },
    { resource: 'devices', action: 'execute' },
    { resource: 'alerts', action: 'read' },
    { resource: 'alerts', action: 'acknowledge' },
    { resource: 'remote', action: 'access' }
  ],
  resourceLabels: {
    devices: 'Devices',
    alerts: 'Alerts',
    remote: 'Remote Access'
  },
  actionLabels: {
    read: 'Read',
    write: 'Write',
    execute: 'Execute',
    acknowledge: 'Acknowledge',
    access: 'Access'
  }
};

describe('RoleManager role-type filter select accessible name (#7156)', () => {
  it('gives the role-type filter select a real accessible name', () => {
    render(<RoleManager roles={[]} onViewUsers={() => {}} />);
    expect(screen.getByRole('combobox', { name: 'Role type' })).toBeInTheDocument();
  });
});

describe('DeleteRoleModal translations', () => {
  const role: Role = {
    id: 'custom-1',
    name: 'Technician',
    description: null,
    scope: 'partner',
    isSystem: false,
    userCount: 2,
    createdAt: '2026-05-21T00:00:00Z',
    updatedAt: '2026-05-21T00:00:00Z'
  };

  it('renders complete interpolated delete and assigned-user sentences', () => {
    render(
      <DeleteRoleModal
        isOpen
        role={role}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    );

    expect(screen.getByText('Are you sure you want to delete the role Technician? This action cannot be undone.')).toBeTruthy();
    expect(screen.getByText('This role has 2 assigned users and cannot be deleted.')).toBeTruthy();
  });
});

const openAdministrator = () =>
  fireEvent.click(within(screen.getByTestId('roles-list-table-row-sys-1')).getByRole('button', { name: 'Administrator' }));

describe('RoleManager — catalog fetch failure handling (Todd review on #802)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    navigateToMock.mockReset();
  });

  it('Create modal shows an inline error + Retry button when catalog fetch returns 500', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      if (String(input) === '/permissions/catalog') {
        return makeJsonResponse({}, false, 500);
      }
      return makeJsonResponse({});
    });

    render(<RoleFormModal isOpen mode="create" onSubmit={() => {}} onCancel={() => {}} />);

    // Wait for the error UI instead of the spinner.
    await screen.findByText((t) => t.startsWith('Failed to load permissions'));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();

    // Spinner row must be gone.
    expect(screen.queryByText('Loading permissions...')).toBeNull();
  });

  it('Create button is disabled while the catalog has not loaded (protects against silent zero-permission role creation)', async () => {
    // Never resolve the catalog fetch so the matrix stays in the loading state.
    fetchWithAuthMock.mockImplementation(async (input) => {
      if (String(input) === '/permissions/catalog') {
        return new Promise<Response>(() => {});
      }
      return makeJsonResponse({});
    });

    render(<RoleFormModal isOpen mode="create" onSubmit={() => {}} onCancel={() => {}} />);

    // Type a name so the !name.trim() condition is not the one disabling submit.
    const nameInput = await screen.findByLabelText('Name');
    fireEvent.change(nameInput, { target: { value: 'Tech' } });

    const submitButton = screen.getByRole('button', { name: 'Create Role' }) as HTMLButtonElement;
    expect(submitButton.disabled).toBe(true);
  });

  it('Retry re-fetches the catalog and renders the matrix on the second attempt', async () => {
    let attempt = 0;
    fetchWithAuthMock.mockImplementation(async (input) => {
      if (String(input) === '/permissions/catalog') {
        attempt += 1;
        if (attempt === 1) return makeJsonResponse({}, false, 503);
        return makeJsonResponse(sampleCatalog);
      }
      return makeJsonResponse({});
    });

    render(<RoleFormModal isOpen mode="create" onSubmit={() => {}} onCancel={() => {}} />);

    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);

    // After retry, the matrix headers must render.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Read' })).toBeTruthy();
    });
    expect(attempt).toBe(2);
  });

  it('on 401 the modal redirects to /login and does NOT set the error state', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      if (String(input) === '/permissions/catalog') {
        return makeJsonResponse({}, false, 401);
      }
      return makeJsonResponse({});
    });

    render(<RoleFormModal isOpen mode="create" onSubmit={() => {}} onCancel={() => {}} />);

    await waitFor(() => {
      expect(navigateToMock).toHaveBeenCalledWith('/login', { replace: true });
    });

    // Error UI should NOT be shown when we're redirecting.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('the permissions window shows the role-permissions error UI when /roles/:id fetch fails (issue #832)', async () => {
    // Catalog loads fine; the role-detail fetch fails. Previously the
    // expansion row would render a misleading zero-permissions matrix.
    // Now it should render the inline error block with a Retry button.
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/permissions/catalog') {
        return makeJsonResponse({
          permissions: [{ resource: 'devices', action: 'read' }],
          resourceLabels: { devices: 'Devices' },
          actionLabels: { read: 'Read' },
        });
      }
      if (url.startsWith('/roles/')) {
        return makeJsonResponse({}, false, 500);
      }
      return makeJsonResponse({});
    });

    const systemRole: Role = {
      id: 'sys-1',
      name: 'Administrator',
      description: null,
      scope: 'system',
      isSystem: true,
      userCount: 1,
      createdAt: '2026-05-21T00:00:00Z',
      updatedAt: '2026-05-21T00:00:00Z'
    };

    render(<RoleManager roles={[systemRole]} onViewUsers={() => {}} />);

    openAdministrator();

    // Inline error block + Retry — NOT a blank PermissionMatrix.
    await screen.findByText((t) => t.startsWith('Failed to load permissions'));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('Retry in the permissions window refetches /roles/:id and renders the matrix on the second attempt (issue #832)', async () => {
    // First call to /roles/:id fails 500; second call (after Retry) succeeds.
    let roleCallCount = 0;
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/permissions/catalog') {
        return makeJsonResponse({
          permissions: [{ resource: 'devices', action: 'read' }],
          resourceLabels: { devices: 'Devices' },
          actionLabels: { read: 'Read' },
        });
      }
      if (url.startsWith('/roles/')) {
        roleCallCount += 1;
        if (roleCallCount === 1) return makeJsonResponse({}, false, 500);
        return makeJsonResponse({ permissions: [{ resource: 'devices', action: 'read' }] });
      }
      return makeJsonResponse({});
    });

    const systemRole: Role = {
      id: 'sys-1',
      name: 'Administrator',
      description: null,
      scope: 'system',
      isSystem: true,
      userCount: 1,
      createdAt: '2026-05-21T00:00:00Z',
      updatedAt: '2026-05-21T00:00:00Z'
    };

    render(<RoleManager roles={[systemRole]} onViewUsers={() => {}} />);
    openAdministrator();
    await screen.findByText((t) => t.startsWith('Failed to load permissions'));

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    // After successful retry, the matrix renders. The error block is gone.
    await waitFor(() => {
      expect(roleCallCount).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByText((t) => t.startsWith('Failed to load permissions'))).toBeNull();
    });
  });

  it('the permissions window shows the error UI when catalog fetch fails (and /roles/:id succeeds)', async () => {
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/permissions/catalog') {
        return makeJsonResponse({}, false, 500);
      }
      if (url.startsWith('/roles/')) {
        return makeJsonResponse({ permissions: [{ resource: 'devices', action: 'read' }] });
      }
      return makeJsonResponse({});
    });

    const systemRole: Role = {
      id: 'sys-1',
      name: 'Administrator',
      description: null,
      scope: 'system',
      isSystem: true,
      userCount: 1,
      createdAt: '2026-05-21T00:00:00Z',
      updatedAt: '2026-05-21T00:00:00Z'
    };

    render(<RoleManager roles={[systemRole]} onViewUsers={() => {}} />);

    openAdministrator();

    await screen.findByText((t) => t.startsWith('Failed to load permissions'));
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('PermissionMatrix — renders sparsely from catalog', () => {
  it('renders only catalog actions in the header (no view/create/update)', () => {
    render(
      <PermissionMatrix
        catalog={sampleCatalog}
        permissions={[]}
        onChange={() => {}}
      />
    );

    // Header should NOT show the legacy UI verbs.
    expect(screen.queryByRole('button', { name: 'View' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();

    // Header SHOULD show the catalog's actions.
    expect(screen.getByRole('button', { name: 'Read' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Access' })).toBeTruthy();
  });

  it('does not render checkboxes for (resource, action) pairs that are not in the catalog', () => {
    const { container } = render(
      <PermissionMatrix
        catalog={sampleCatalog}
        permissions={[]}
        onChange={() => {}}
      />
    );

    // Catalog has 6 permissions; only 6 cells should have a checkbox.
    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    expect(checkboxes.length).toBe(6);
  });

  it('toggling a catalog cell calls onChange with the catalog-valid pair', () => {
    const onChange = vi.fn();
    render(
      <PermissionMatrix
        catalog={sampleCatalog}
        permissions={[]}
        onChange={onChange}
      />
    );

    // Find the row for "Remote Access" — its only action is "Access".
    const rows = screen.getAllByRole('row');
    const remoteRow = rows.find((r) => within(r).queryByRole('button', { name: 'Remote Access' }));
    expect(remoteRow).toBeTruthy();

    const checkbox = within(remoteRow!).getByRole('checkbox');
    fireEvent.click(checkbox);

    expect(onChange).toHaveBeenCalledTimes(1);
    const calledWith = onChange.mock.calls[0][0] as Permission[];
    expect(calledWith).toEqual([{ resource: 'remote', action: 'access' }]);
  });

  it('toggleRow only emits catalog-supported actions for that resource', () => {
    const onChange = vi.fn();
    render(
      <PermissionMatrix
        catalog={sampleCatalog}
        permissions={[]}
        onChange={onChange}
      />
    );

    // Click the "Alerts" row toggle.
    const alertsButton = screen.getByRole('button', { name: 'Alerts' });
    fireEvent.click(alertsButton);

    expect(onChange).toHaveBeenCalledTimes(1);
    const emitted = onChange.mock.calls[0][0] as Permission[];
    // alerts has read + acknowledge in the catalog. Nothing else.
    const keys = emitted.map((p) => `${p.resource}:${p.action}`).sort();
    expect(keys).toEqual(['alerts:acknowledge', 'alerts:read']);
  });
});

describe('RoleFormModal — opening', () => {
  // React runs passive effects some time after the window is on the page. A form
  // that is filled there overwrites what was typed in between.
  it.each(['edit', 'clone'] as const)('%s: keeps what is typed the moment the window is on the page', async (mode) => {
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: true, status: 200, json: async () => ({ permissions: [], resourceLabels: {}, actionLabels: {} }) } as Response);
    const role = { id: 'r1', name: 'Child', description: null, scope: 'organization', isSystem: false, userCount: 0, createdAt: '2026-01-01', updatedAt: '2026-01-01', permissions: [] } as unknown as Role;
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const wasActEnv = env.IS_REACT_ACT_ENVIRONMENT;
    env.IS_REACT_ACT_ENVIRONMENT = false; // as in a browser: nothing flushes the effects for us
    try {
      const modal = (isOpen: boolean) => (
        <RoleFormModal isOpen={isOpen} mode={mode} role={isOpen ? role : null} onSubmit={vi.fn()} onCancel={vi.fn()} />
      );
      const typed = new Promise<HTMLInputElement>((resolve) => {
        new MutationObserver((_, observer) => {
          const name = document.querySelector<HTMLInputElement>('input[placeholder="e.g., Technician"]');
          if (!name) return;
          observer.disconnect();
          fireEvent.change(name, { target: { value: 'Dup' } });
          resolve(name);
        }).observe(document.body, { childList: true, subtree: true });
      });
      root.render(modal(false));
      await new Promise((resolve) => setTimeout(resolve, 20));
      root.render(modal(true));
      const name = await typed;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(name).toHaveValue('Dup');
    } finally {
      root.unmount();
      await new Promise((resolve) => setTimeout(resolve, 0));
      env.IS_REACT_ACT_ENVIRONMENT = wasActEnv;
      container.remove();
    }
  });
});

describe('RoleFormModal — submits catalog-valid pairs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchWithAuthMock.mockImplementation(async (input) => {
      const url = String(input);
      if (url === '/permissions/catalog') {
        return makeJsonResponse(sampleCatalog);
      }
      return makeJsonResponse({});
    });
  });

  it('renders the matrix from the fetched catalog and submits only catalog pairs', async () => {
    const onSubmit = vi.fn();

    render(
      <RoleFormModal
        isOpen
        mode="create"
        onSubmit={onSubmit}
        onCancel={() => {}}
      />
    );

    // Wait for catalog fetch and matrix render.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Read' })).toBeTruthy();
    });

    // Tick the (devices, write) cell.
    const rows = screen.getAllByRole('row');
    const devicesRow = rows.find((r) => within(r).queryByRole('button', { name: 'Devices' }));
    expect(devicesRow).toBeTruthy();
    const checkboxes = within(devicesRow!).getAllByRole('checkbox');
    // devices supports read, write, execute → 3 checkboxes. Pick the middle (write).
    expect(checkboxes.length).toBe(3);
    fireEvent.click(checkboxes[1]);

    // Fill name and submit.
    const nameInput = screen.getByLabelText('Name');
    fireEvent.change(nameInput, { target: { value: 'Test Role' } });

    const submitButton = screen.getByRole('button', { name: 'Create Role' });
    fireEvent.click(submitButton);

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const submitted = onSubmit.mock.calls[0][0] as { permissions: Permission[] };
    expect(submitted.permissions).toEqual([{ resource: 'devices', action: 'write' }]);
  });

  // Regression: previously the Edit modal opened with name="" description=""
  // and every permission unchecked because the reset hook used useState(() => {})
  // instead of useEffect. The initializer ran once on first mount (when role
  // was null) and never re-ran when role was later populated, so the form was
  // always blank. The fix in this commit re-runs the reset on [isOpen, role, mode].
  it('Edit mode loads the existing role: name, description, and matching cells are populated', async () => {
    const existingRole: Role = {
      id: 'role-test-1',
      name: 'Test',
      description: 'A test role with two permissions',
      scope: 'organization',
      isSystem: false,
      permissions: [
        { resource: 'devices', action: 'read' },
        { resource: 'alerts', action: 'acknowledge' }
      ],
      userCount: 0,
      createdAt: '2026-05-21T00:00:00Z',
      updatedAt: '2026-05-21T00:00:00Z'
    };

    // Mount with isOpen=false first so the modal hooks see role=null on initial
    // mount, then flip to isOpen=true. This reproduces the real RolesPage flow,
    // where the modal lives in the tree before the user clicks Edit.
    const { rerender } = render(
      <RoleFormModal
        isOpen={false}
        mode="edit"
        role={null}
        onSubmit={() => {}}
        onCancel={() => {}}
      />
    );

    rerender(
      <RoleFormModal
        isOpen
        mode="edit"
        role={existingRole}
        onSubmit={() => {}}
        onCancel={() => {}}
      />
    );

    // Name and description must be populated from the role.
    const nameInput = (await screen.findByLabelText('Name')) as HTMLInputElement;
    const descriptionInput = screen.getByLabelText('Description') as HTMLInputElement;
    expect(nameInput.value).toBe('Test');
    expect(descriptionInput.value).toBe('A test role with two permissions');

    // Wait for catalog fetch + matrix render.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Read' })).toBeTruthy();
    });

    // Exactly two checkboxes in the matrix should be checked: (devices,read)
    // and (alerts,acknowledge). The matrix renders 6 cells total per the
    // sample catalog.
    const rows = screen.getAllByRole('row');
    const devicesRow = rows.find((r) => within(r).queryByRole('button', { name: 'Devices' }));
    const alertsRow = rows.find((r) => within(r).queryByRole('button', { name: 'Alerts' }));
    expect(devicesRow).toBeTruthy();
    expect(alertsRow).toBeTruthy();

    // devices row: read should be checked, write + execute unchecked.
    const devicesBoxes = within(devicesRow!).getAllByRole('checkbox') as HTMLInputElement[];
    expect(devicesBoxes.length).toBe(3);
    expect(devicesBoxes[0].checked).toBe(true); // read
    expect(devicesBoxes[1].checked).toBe(false); // write
    expect(devicesBoxes[2].checked).toBe(false); // execute

    // alerts row: read unchecked, acknowledge checked.
    const alertsBoxes = within(alertsRow!).getAllByRole('checkbox') as HTMLInputElement[];
    expect(alertsBoxes.length).toBe(2);
    expect(alertsBoxes[0].checked).toBe(false); // read
    expect(alertsBoxes[1].checked).toBe(true); // acknowledge
  });

  // Belt-and-suspenders: also exercise the "open Edit for role A, close, then
  // open Edit for role B" flow. With the old useState() initializer the
  // second open would keep role A's state. With useEffect on [isOpen, role,
  // mode] each open re-populates from the new role.
  it('Edit mode repopulates when reopened for a different role', async () => {
    const roleA: Role = {
      id: 'role-a',
      name: 'Role A',
      description: 'A',
      scope: 'organization',
      isSystem: false,
      permissions: [{ resource: 'devices', action: 'read' }],
      userCount: 0,
      createdAt: '2026-05-21T00:00:00Z',
      updatedAt: '2026-05-21T00:00:00Z'
    };
    const roleB: Role = {
      id: 'role-b',
      name: 'Role B',
      description: 'B',
      scope: 'organization',
      isSystem: false,
      permissions: [{ resource: 'remote', action: 'access' }],
      userCount: 0,
      createdAt: '2026-05-21T00:00:00Z',
      updatedAt: '2026-05-21T00:00:00Z'
    };

    const { rerender } = render(
      <RoleFormModal isOpen={false} mode="edit" role={null} onSubmit={() => {}} onCancel={() => {}} />
    );

    rerender(<RoleFormModal isOpen mode="edit" role={roleA} onSubmit={() => {}} onCancel={() => {}} />);
    await waitFor(() => {
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Role A');
    });

    // Close, then open again for role B.
    rerender(<RoleFormModal isOpen={false} mode="edit" role={null} onSubmit={() => {}} onCancel={() => {}} />);
    rerender(<RoleFormModal isOpen mode="edit" role={roleB} onSubmit={() => {}} onCancel={() => {}} />);

    await waitFor(() => {
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Role B');
    });
    expect((screen.getByLabelText('Description') as HTMLInputElement).value).toBe('B');
  });
});

describe('PermissionMatrix — accessible names', () => {
  it('names every checkbox by its resource and action', () => {
    render(<PermissionMatrix catalog={sampleCatalog} permissions={[{ resource: 'devices', action: 'write' }]} onChange={() => {}} />);
    expect(screen.getByRole('checkbox', { name: 'Devices: Write' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Alerts: Acknowledge' })).not.toBeChecked();
  });
});

describe('role windows are dialogs', () => {
  const role: Role = {
    id: 'custom-1', name: 'Technician', description: null, scope: 'partner', isSystem: false,
    userCount: 0, createdAt: '2026-05-21T00:00:00Z', updatedAt: '2026-05-21T00:00:00Z', permissions: [],
  };
  const escape = (el: HTMLElement) => fireEvent.keyDown(el, { key: 'Escape' });
  const hasFocus = (el: HTMLElement) => waitFor(() => expect(el.contains(document.activeElement)).toBe(true));

  beforeEach(() => {
    fetchWithAuthMock.mockReset();
    fetchWithAuthMock.mockImplementation(async () => makeJsonResponse(sampleCatalog));
  });

  function openForm(loading = false) {
    const onCancel = vi.fn();
    render(<RoleFormModal isOpen mode="edit" role={role} onSubmit={vi.fn()} onCancel={onCancel} loading={loading} />);
    return { onCancel, dialog: screen.getByRole('dialog', { name: 'Edit Role' }) };
  }

  it('the form takes the focus, and Escape closes it while nothing was changed', async () => {
    const { onCancel, dialog } = openForm();
    await hasFocus(dialog);
    escape(dialog);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('Escape asks before typed input is lost', async () => {
    const { onCancel, dialog } = openForm();
    const name = within(dialog).getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'Senior technician' } });
    escape(dialog);
    const question = (await screen.findByTestId('settings-discard-dialog')).closest<HTMLElement>('[role="dialog"]')!;
    expect(onCancel).not.toHaveBeenCalled();

    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(name).toHaveValue('Senior technician');
    expect(onCancel).not.toHaveBeenCalled();

    escape(dialog);
    fireEvent.click(await screen.findByTestId('settings-discard-confirm'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a closed window holds nothing, also when its page speaks of another role meanwhile', async () => {
    const props = { mode: 'edit' as const, onSubmit: vi.fn(), onCancel: vi.fn() };
    const { rerender } = render(<RoleFormModal isOpen role={role} {...props} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Senior technician' } });
    expect(leavingAsks()).toBe(true);
    rerender(<RoleFormModal isOpen={false} role={{ ...role, name: 'Viewer' }} {...props} />);
    expect(leavingAsks()).toBe(false);
  });

  it('Escape does nothing while the role is being saved', () => {
    const { onCancel, dialog } = openForm(true);
    escape(dialog);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('the delete window closes on Escape', async () => {
    const onCancel = vi.fn();
    render(<DeleteRoleModal isOpen role={role} onConfirm={vi.fn()} onCancel={onCancel} />);
    const dialog = screen.getByRole('dialog', { name: 'Delete role' });
    await hasFocus(dialog);
    escape(dialog);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('the users window closes on Escape and its close button has a name', async () => {
    const onClose = vi.fn();
    render(<RoleUsersModal isOpen role={role} users={[]} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    await hasFocus(dialog);
    escape(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

it('each button of a row says which role it is for', () => {
  const role = (id: string, name: string, isSystem: boolean, userCount: number): Role => ({
    id, name, isSystem, userCount, description: null, scope: 'partner', createdAt: '2026-05-21T00:00:00Z', updatedAt: '2026-05-21T00:00:00Z',
  });
  const none = () => {};
  render(<RoleManager roles={[role('r1', 'Dispatcher', false, 2), role('r2', 'Technician', false, 1), role('r3', 'Viewer', true, 2)]} onEditRole={none} onCloneRole={none} onDeleteRole={none} onViewUsers={none} />);
  const names = (id: string) => within(screen.getByTestId(`roles-list-table-row-${id}`)).getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent);
  expect(names('r1')).toEqual(['Dispatcher', '2 users: Dispatcher', 'Edit: Dispatcher', 'Actions for Dispatcher']);
  expect(names('r2')).toEqual(['Technician', '1 user: Technician', 'Edit: Technician', 'Actions for Technician']);
  // A built-in role is only copied.
  expect(names('r3').slice(0, 3)).toEqual(['Viewer', '2 users: Viewer', 'Clone: Viewer']);
});
