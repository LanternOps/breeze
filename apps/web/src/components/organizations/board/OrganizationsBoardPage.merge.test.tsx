// apps/web/src/components/organizations/board/OrganizationsBoardPage.merge.test.tsx
// Where the selection goes after a merge whose surviving organization the page does not know.
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MergeOrgModalProps } from '@/components/settings/MergeOrgModal';
import { fetchWithAuth } from '@/stores/auth';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { ALPHA, BETA, GAMMA, flush, mockBoardApi, signInForBoard } from './boardTestKit';

const showToast = vi.hoisted(() => vi.fn());
const dialog = vi.hoisted(() => ({ props: null as unknown }));
const store = vi.hoisted(() => ({
  currentOrgId: null as string | null,
  organizations: [],
  serviceManagementMode: 'native',
  fetchOrganizations: vi.fn().mockResolvedValue(undefined),
  selectOrganization: vi.fn(),
  selectAllOrgs: vi.fn(),
}));
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
vi.mock('@/components/shared/Toast', () => ({ showToast }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
vi.mock('@/components/settings/MergeOrgModal', () => ({
  default: (props: unknown) => {
    dialog.props = props;
    return null;
  },
}));
vi.mock('@/stores/orgStore', () => ({
  useOrgStore: Object.assign((selector?: (s: typeof store) => unknown) => (selector ? selector(store) : undefined), { getState: () => store }),
}));
vi.mock('@/lib/authScope', () => {
  const claims = { scope: 'partner', orgId: null, partnerId: 'partner-1' };
  return { useJwtClaims: () => ({ status: 'resolved', claims }), getJwtClaims: () => claims };
});
vi.mock('@/lib/permissions', () => ({ hasPermission: () => true, usePermissions: () => ({ permissions: [], can: () => true }) }));

beforeEach(() => {
  signInForBoard();
  vi.useFakeTimers();
  vi.clearAllMocks();
  store.currentOrgId = ALPHA.id;
});
afterEach(() => {
  vi.useRealTimers();
  window.location.hash = '';
});

it.each<[string, (props: MergeOrgModalProps) => void]>([
  ['a finished merge', (props) => props.onMerged(ALPHA.id, 'not-in-the-list')],
  ['a merge without a result', (props) => props.onProgressUnknown!({ loser: ALPHA, survivor: undefined, jobId: 'j1', runNotFound: true })],
])('selects all organizations after %s when the surviving organization is not known', async (_name, end) => {
  const api = mockBoardApi(vi.mocked(fetchWithAuth));
  render(<OrganizationsBoardPage />);
  await flush();
  fireEvent.click(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`org-board-menu-${ALPHA.id}`));
  fireEvent.click(screen.getByTestId(/^org-board-action-merge-/));
  await flush();
  api.state.orgs = [BETA, GAMMA];
  store.fetchOrganizations.mockClear();
  act(() => end(dialog.props as MergeOrgModalProps));
  await flush();
  expect(store.selectAllOrgs).toHaveBeenCalledTimes(1);
  expect(store.selectOrganization).not.toHaveBeenCalled();
  expect(showToast).not.toHaveBeenCalled();
  expect(store.selectAllOrgs.mock.invocationCallOrder[0]).toBeLessThan(store.fetchOrganizations.mock.invocationCallOrder[0]!);
});
