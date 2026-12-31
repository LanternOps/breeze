// apps/web/src/components/organizations/board/OrganizationsBoardPage.edit.test.tsx
//
// The row menu's Edit item and the dialog it opens (#16016): the status
// dropdown already existed on the add form but was never mounted for an
// existing organization, so a suspended or churned client could not be
// changed anywhere in the UI. These tests pin the gate (who sees Edit),
// the seeded values, the PATCH on save, and the toast.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { fetchWithAuth } from '@/stores/auth';
import { ALPHA, flush, mockBoardApi, signInForBoard } from './boardTestKit';
import type { Organization } from '@/components/settings/organizationTypes';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
const showToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/shared/Toast', () => ({ showToast }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const applyOrgSwitchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: applyOrgSwitchMock, keepHashAcrossOrgSwitch: () => () => {} }));
const store = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  serviceManagementMode: 'native' as 'native' | 'external' | 'off',
  fetchOrganizations: vi.fn().mockResolvedValue(undefined),
  selectOrganization: vi.fn(),
  selectAllOrgs: vi.fn(),
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: Object.assign((selector?: (s: typeof store) => unknown) => (selector ? selector(store) : undefined), {
    getState: () => store,
  }),
}));
const auth = vi.hoisted(() => ({
  scope: 'partner' as 'system' | 'partner' | 'organization' | null,
  permissions: [{ resource: '*', action: '*' }] as Array<{ resource: string; action: string }>,
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved' as const, claims: { scope: auth.scope, orgId: null, partnerId: 'partner-1' } }),
  getJwtClaims: () => ({ scope: auth.scope, orgId: null, partnerId: 'partner-1' }),
}));
vi.mock('@/lib/permissions', () => ({
  hasPermission: () => true,
  usePermissions: () => ({
    permissions: auth.permissions,
    can: (resource: string, action: string) =>
      auth.permissions.some((p) => (p.resource === resource || p.resource === '*') && (p.action === action || p.action === '*')),
  }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

function openMenu(id: string) {
  fireEvent.click(desktop().getByTestId(`org-board-menu-${id}`));
  return within(screen.getByRole('menu'));
}

/** A live, non-archived org whose status is not editable: the merge window. */
const MERGING: Organization = {
  id: 'dddddddd-8888-4888-8888-888888888888',
  name: 'Zeta Merging',
  status: 'merging',
  type: 'customer',
  deviceCount: 1,
  createdAt: '2026-01-06T00:00:00Z',
};

describe('OrganizationsBoardPage — edit organization', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    showToast.mockClear();
    navigateTo.mockClear();
    applyOrgSwitchMock.mockClear();
    auth.scope = 'partner';
    auth.permissions = [{ resource: '*', action: '*' }];
    store.currentOrgId = null;
    store.organizations = [];
    store.serviceManagementMode = 'native';
    store.fetchOrganizations.mockClear();
    signInForBoard();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('offers Edit on a live org and opens the dialog seeded with its values', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-edit-/));
    await flush();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByLabelText('Organization name')).toHaveValue('Alpha Ltd');
    // Orgs without a slug get the generated one seeded, so the form is valid on open.
    expect(within(dialog).getByLabelText('Slug')).toHaveValue('alpha-ltd');
    expect(within(dialog).getByLabelText('Status')).toHaveValue('active');
  });

  it('PATCHes the org on save, toasts, closes, and the row shows the new status', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-edit-/));
    await flush();
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'suspended' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await flush();
    const patch = fetchMock.mock.calls.find((c) => c[0] === `/orgs/organizations/${ALPHA.id}` && (c[1] as RequestInit)?.method === 'PATCH');
    expect(patch).toBeTruthy();
    expect(JSON.parse(String((patch![1] as RequestInit).body)).status).toBe('suspended');
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Alpha Ltd updated.' });
    expect(screen.queryByRole('dialog')).toBeNull();
    // The refetched list carries the new status, so the row reflects it.
    expect(desktop().getByText('Suspended')).toBeTruthy();
  });

  it('hides Edit without organizations:write', async () => {
    auth.permissions = [];
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    expect(openMenu(ALPHA.id).queryByTestId(/^org-board-action-edit-/)).toBeNull();
  });

  it('hides Edit on an org whose status is not editable (merging)', async () => {
    mockBoardApi(fetchMock, { orgs: [ALPHA, MERGING] });
    render(<OrganizationsBoardPage />);
    await flush();
    expect(openMenu(ALPHA.id).getByTestId(/^org-board-action-edit-/)).toBeTruthy();
    expect(openMenu(MERGING.id).queryByTestId(/^org-board-action-edit-/)).toBeNull();
  });
});
