/** What a press draws: the cells of a row whose data did not change are kept (200 rows on a page). */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { fetchWithAuth } from '@/stores/auth';
import { ALPHA, BETA, GAMMA, flush, mockBoardApi, renderedRowIds, signInForBoard } from './boardTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast: vi.fn() }));
const navigateTo = vi.hoisted(() => vi.fn());
vi.mock('@/lib/navigation', () => ({ navigateTo }));
const applyOrgSwitchMock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orgSwitch', () => ({ applyOrgSwitch: applyOrgSwitchMock, keepHashAcrossOrgSwitch: () => () => {} }));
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

/** The organizations whose chips were drawn, in the table and in the cards. */
const drawn = vi.hoisted(() => [] as string[]);
vi.mock('./ReadinessChips', () => ({
  ReadinessChips: ({ row }: { row: { org: { id: string } } }) => {
    drawn.push(row.org.id);
    return <span data-testid="chips" />;
  },
}));

const desktop = () => within(screen.getByTestId('responsive-table-desktop'));

beforeEach(async () => {
  signInForBoard();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-13T12:00:00.000Z'));
  window.location.hash = '';
  window.localStorage.clear();
  auth.permissions = [{ resource: '*', action: '*' }];
  mockBoardApi(vi.mocked(fetchWithAuth));
  render(<OrganizationsBoardPage />);
  await flush();
  await flush();
  expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id, GAMMA.id]);
  drawn.length = 0;
});
afterEach(() => vi.useRealTimers());

it('another order draws no row again', async () => {
  const sort = () => fireEvent.click(desktop().getByTestId('org-board-table-sort-name'));
  sort();
  await flush();
  if (renderedRowIds()[0] === ALPHA.id) sort();
  await flush();
  expect(renderedRowIds()).toEqual([GAMMA.id, BETA.id, ALPHA.id]);
  expect(drawn).toEqual([]);
});

it('a search draws no row again that stays', async () => {
  fireEvent.change(screen.getByTestId('org-board-search'), { target: { value: 'ltd' } });
  await flush(1000);
  expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id]);
  expect(drawn).toEqual([]);
});
