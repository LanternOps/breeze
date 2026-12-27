// Where keyboard focus is after an archive, on real timers.
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { fetchWithAuth } from '@/stores/auth';
import { ALPHA, mockBoardApi } from './boardTestKit';

vi.mock('@/stores/auth', () => ({ useAuthStore: () => true, fetchWithAuth: vi.fn(), handleSessionExpired: vi.fn() }));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const applyOrgSwitchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: applyOrgSwitchMock }));
// The workspace (OrgSwitcher) selection and the partner's Service Management
// mode, read through store selectors; mutate per test before rendering.
const store = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  organizations: [] as Array<{ id: string; name: string }>,
  serviceManagementMode: 'native' as 'native' | 'external' | 'off',
  fetchOrganizations: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: Object.assign((selector?: (s: typeof store) => unknown) => (selector ? selector(store) : undefined), {
    getState: () => store,
  }),
}));
// Partner-scope gating (merge) and the tickets:write gate (New ticket).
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

const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

beforeEach(() => {
  vi.mocked(fetchWithAuth).mockReset();
  window.location.hash = '';
  window.localStorage.clear();
  mockBoardApi(vi.mocked(fetchWithAuth));
});

describe('OrganizationsBoardPage — focus around the archive dialog', () => {
  const openArchive = async () => {
    const user = userEvent.setup();
    render(<OrganizationsBoardPage />);
    await screen.findByTestId('responsive-table-desktop');
    await user.click(desktop().getByTestId(`org-board-more-${ALPHA.id}`));
    await user.click(screen.getByTestId('org-board-menu-archive'));
    // The dialog takes focus once, some frames after it opened.
    await waitFor(() => expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement));
    return user;
  };

  it('Close of the result gives focus to the page heading: the row went with its menu button', async () => {
    const user = await openArchive();
    await user.click(screen.getByTestId('org-archive-submit'));
    await screen.findByTestId('org-archive-done');
    expect(desktop().queryByTestId(`org-board-more-${ALPHA.id}`)).toBeNull();
    await user.click(screen.getByTestId('org-archive-close'));
    await waitFor(() => expect(screen.getByTestId('org-board-heading')).toHaveFocus());
  });

  it('Cancel gives focus back to the menu button of the row', async () => {
    const user = await openArchive();
    await user.click(screen.getByTestId('org-archive-cancel'));
    await waitFor(() => expect(desktop().getByTestId(`org-board-more-${ALPHA.id}`)).toHaveFocus());
  });
});
