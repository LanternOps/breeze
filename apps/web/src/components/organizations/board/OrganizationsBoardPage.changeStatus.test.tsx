// apps/web/src/components/organizations/board/OrganizationsBoardPage.changeStatus.test.tsx
//
// The row menu's Change status item and the dialog it opens (#16016): the
// status dropdown already existed on the add form but was never mounted for an
// existing organization, so a suspended or churned client could not be changed
// anywhere in the UI. These tests pin the gate (who sees Change status), the
// target list and confirmation text per source status, the status-only PATCH on
// confirm, the toast, and the suspended read the filter triggers.
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { fetchWithAuth } from '@/stores/auth';
import { ALPHA, flush, mockBoardApi, signInForBoard } from './boardTestKit';
import { encodeListFilter } from '../../shared/list/listFilterCodec';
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

/** A live, non-archived org whose status may not change: the merge window. */
const MERGING: Organization = {
  id: 'dddddddd-8888-4888-8888-888888888888',
  name: 'Zeta Merging',
  status: 'merging',
  type: 'customer',
  deviceCount: 1,
  createdAt: '2026-01-06T00:00:00Z',
};
/** A suspended org: reachable only through the status filter, reactivatable from its row. */
const SUSPENDED: Organization = {
  id: 'eeeeeeee-9999-4999-8999-999999999999',
  name: 'Eta Suspended',
  status: 'suspended',
  type: 'customer',
  deviceCount: 2,
  createdAt: '2026-01-07T00:00:00Z',
};

describe('OrganizationsBoardPage — change status', () => {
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

  it('offers Change status on a live org and opens the dialog with its targets, nothing preselected', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-changeStatus-/));
    await flush();
    const dialog = screen.getByRole('dialog');
    // An active org may move to trial, suspended or offboarding. Churned is
    // not a direct target: active/trial → churned skips the agent uninstall,
    // leaving devices with an agent that can no longer sign in.
    expect(within(dialog).getByTestId('org-status-target-trial')).toBeTruthy();
    expect(within(dialog).getByTestId('org-status-target-suspended')).toBeTruthy();
    expect(within(dialog).getByTestId('org-status-target-offboarding')).toBeTruthy();
    expect(within(dialog).queryByTestId('org-status-target-churned')).toBeNull();
    // Nothing is preselected: no radio is checked and the confirm button
    // stays disabled until a choice is made.
    expect((within(dialog).getByTestId('org-status-target-trial') as HTMLInputElement).checked).toBe(false);
    expect((within(dialog).getByTestId('org-status-target-suspended') as HTMLInputElement).checked).toBe(false);
    expect((within(dialog).getByTestId('org-status-target-offboarding') as HTMLInputElement).checked).toBe(false);
    expect((within(dialog).getByRole('button', { name: 'Change status' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('suspended rows hide the work actions and keep only the status change', async () => {
    mockBoardApi(fetchMock, { orgs: [ALPHA, SUSPENDED] });
    render(<OrganizationsBoardPage />);
    await flush();
    const menu = openMenu(SUSPENDED.id);
    // A suspended org's devices stop reporting and its users cannot sign in:
    // ticket, settings, archive and merge are hidden for it.
    expect(menu.queryByTestId(/^org-board-action-newTicket-/)).toBeNull();
    expect(menu.queryByTestId(/^org-board-action-settings-/)).toBeNull();
    expect(menu.queryByTestId(/^org-board-action-archive-/)).toBeNull();
    expect(menu.queryByTestId(/^org-board-action-merge-/)).toBeNull();
    // The status change back is the one action it keeps.
    expect(menu.getByTestId(/^org-board-action-changeStatus-/)).toBeTruthy();
    // A live org still offers them.
    const liveMenu = openMenu(ALPHA.id);
    expect(liveMenu.getByTestId(/^org-board-action-newTicket-/)).toBeTruthy();
    expect(liveMenu.getByTestId(/^org-board-action-settings-/)).toBeTruthy();
    expect(liveMenu.getByTestId(/^org-board-action-archive-/)).toBeTruthy();
    expect(liveMenu.getByTestId(/^org-board-action-merge-/)).toBeTruthy();
  });

  it('PATCHes only the status on confirm, toasts, closes, and the row shows the new status', async () => {
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(ALPHA.id).getByTestId(/^org-board-action-changeStatus-/));
    await flush();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByTestId('org-status-target-suspended'));
    await flush();
    expect(within(dialog).getByTestId('org-status-confirm-text')).toHaveTextContent('Alpha Ltd will be suspended');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change status' }));
    await flush();
    const patch = fetchMock.mock.calls.find((c) => c[0] === `/orgs/organizations/${ALPHA.id}` && (c[1] as RequestInit)?.method === 'PATCH');
    expect(patch).toBeTruthy();
    // Status-only: the PATCH body carries the status and nothing else.
    expect(JSON.parse(String((patch![1] as RequestInit).body))).toEqual({ status: 'suspended' });
    expect(showToast).toHaveBeenCalledWith({ type: 'success', message: 'Status of Alpha Ltd changed.' });
    expect(screen.queryByRole('dialog')).toBeNull();
    // The refetched list carries the new status, so the row reflects it.
    expect(desktop().getByText('Suspended')).toBeTruthy();
  });

  it('hides Change status without organizations:write', async () => {
    auth.permissions = [];
    mockBoardApi(fetchMock);
    render(<OrganizationsBoardPage />);
    await flush();
    expect(openMenu(ALPHA.id).queryByTestId(/^org-board-action-changeStatus-/)).toBeNull();
  });

  it('hides Change status on an org whose status is not changeable (merging)', async () => {
    mockBoardApi(fetchMock, { orgs: [ALPHA, MERGING] });
    render(<OrganizationsBoardPage />);
    await flush();
    expect(openMenu(ALPHA.id).getByTestId(/^org-board-action-changeStatus-/)).toBeTruthy();
    expect(openMenu(MERGING.id).queryByTestId(/^org-board-action-changeStatus-/)).toBeNull();
  });

  it('a suspended org offers reactivation, trial and offboarding with the reactivate confirmation', async () => {
    mockBoardApi(fetchMock, { orgs: [ALPHA, SUSPENDED] });
    render(<OrganizationsBoardPage />);
    await flush();
    fireEvent.click(openMenu(SUSPENDED.id).getByTestId(/^org-board-action-changeStatus-/));
    await flush();
    const dialog = screen.getByRole('dialog');
    // The suspended exits are exactly the API's lifecycle ones (#2879): no churned.
    expect(within(dialog).getByTestId('org-status-target-active')).toBeTruthy();
    expect(within(dialog).getByTestId('org-status-target-trial')).toBeTruthy();
    expect(within(dialog).getByTestId('org-status-target-offboarding')).toBeTruthy();
    expect(within(dialog).queryByTestId('org-status-target-churned')).toBeNull();
    expect(within(dialog).getByTestId('org-status-confirm-text')).toHaveTextContent('Eta Suspended will be reactivated');
  });

  it('the filter that asks for suspended fetches them with status=suspended and lists them', async () => {
    window.location.hash = `filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'suspended' }] }))}`;
    mockBoardApi(fetchMock, { statusOrgs: [SUSPENDED] });
    render(<OrganizationsBoardPage />);
    await flush(400); // the status-filtered read debounces 300ms
    const statusFetch = fetchMock.mock.calls.find((c) => String(c[0]).includes('status=suspended'));
    expect(statusFetch).toBeTruthy();
    expect(desktop().getByText('Eta Suspended')).toBeTruthy();
  });

  it('re-reads the filtered list after a status change, so the row does not linger under its old status', async () => {
    window.location.hash = `filters=${encodeURIComponent(encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'suspended' }] }))}`;
    mockBoardApi(fetchMock, { statusOrgs: [SUSPENDED] });
    render(<OrganizationsBoardPage />);
    await flush(400);
    const before = fetchMock.mock.calls.filter((c) => String(c[0]).includes('status=suspended')).length;
    fireEvent.click(openMenu(SUSPENDED.id).getByTestId(/^org-board-action-changeStatus-/));
    await flush();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByTestId('org-status-target-active'));
    await flush();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Change status' }));
    await flush(400);
    // The normal list was re-read AND the filtered list too: a second
    // status=suspended fetch after the PATCH.
    const after = fetchMock.mock.calls.filter((c) => String(c[0]).includes('status=suspended')).length;
    expect(after).toBe(before + 1);
  });
});
