/**
 * The board offers Add organization and the import only to a person who may use
 * them: `POST /orgs/organizations` asks for organizations:write, and
 * `POST /orgs/import` for that, sites:write and full partner access. Archive,
 * Restore and Merge in a row's menu ask for organizations:write as well.
 */
import '@/lib/i18n';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import OrganizationsBoardPage from './OrganizationsBoardPage';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { ALPHA, ARCHIVED_ORG, BETA, GAMMA, mockBoardApi, renderedRowIds } from './boardTestKit';

vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved' as const, claims: { scope: 'partner', orgId: null, partnerId: 'partner-1' } }),
  getJwtClaims: () => ({ scope: 'partner', orgId: null, partnerId: 'partner-1' }),
}));

const fetchMock = vi.mocked(fetchWithAuth);
const grants = (...keys: string[]) => keys.map((key) => {
  const [resource, action] = key.split(':');
  return { resource, action };
});
function signIn(permissions: string[] | undefined, canManagePartnerWide: boolean | undefined = true) {
  useAuthStore.setState({ user: { id: 'u-1', permissions: permissions && grants(...permissions), canManagePartnerWide } as never });
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

beforeEach(() => {
  fetchMock.mockReset();
  window.location.hash = '';
  window.localStorage.clear();
});

const READ = ['organizations:read', 'sites:read'];

describe('organizations board: who is offered what', () => {
  it.each([
    ['organizations:write and sites:write', [...READ, 'organizations:write', 'sites:write'], true, { add: true, bulk: true }],
    ['both, without full partner access', [...READ, 'organizations:write', 'sites:write'], false, { add: true, bulk: false }],
    ['organizations:write alone', [...READ, 'organizations:write'], true, { add: true, bulk: false }],
    ['sites:write alone', [...READ, 'sites:write'], true, { add: false, bulk: false }],
    ['the read permission alone', READ, true, { add: false, bulk: false }],
    ['permissions not loaded yet', undefined, undefined, { add: false, bulk: false }],
  ] as const)('%s', async (_name, permissions, full, offered) => {
    signIn(permissions && [...permissions], full);
    mockBoardApi(fetchMock, {});
    render(<OrganizationsBoardPage />);
    await settle();
    expect(screen.queryByTestId('org-board-add') !== null).toBe(offered.add);
    expect(screen.queryByTestId('bulk-org-import-toggle') !== null).toBe(offered.bulk);
    // Every row is still there to read and to open.
    expect(renderedRowIds()).toEqual([ALPHA.id, BETA.id, GAMMA.id]);
    const row = within(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`org-board-table-row-${ALPHA.id}`));
    expect(row.getByRole('link', { name: ALPHA.name })).toHaveAttribute('href', `/organizations/${ALPHA.id}`);
  });

  it.each([
    ['organizations:write', [...READ, 'organizations:write'], 2],
    ['the read permission alone', READ, 0],
    ['permissions not loaded yet', undefined, 0],
  ] as const)('a board without organizations, with %s', async (_name, permissions, buttons) => {
    signIn(permissions && [...permissions]);
    mockBoardApi(fetchMock, { orgs: [] });
    render(<OrganizationsBoardPage />);
    await settle();
    expect(screen.getByTestId('org-board-empty')).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: 'Add organization' })).toHaveLength(buttons);
  });

  it.each([
    ['organizations:write and full partner access', [...READ, 'organizations:write'], true, 3],
    ['organizations:write without full partner access', [...READ, 'organizations:write'], false, 0],
    ['the read permission alone', READ, true, 0],
  ] as const)('the order can be changed with %s: %s', async (_name, permissions, full, handles) => {
    signIn([...permissions], full);
    mockBoardApi(fetchMock, {});
    render(<OrganizationsBoardPage />);
    await settle();
    expect(screen.queryAllByTestId('org-board-drag-handle')).toHaveLength(handles);
    expect(screen.queryByText(/drag a row/) !== null).toBe(handles > 0);
  });

  const menuOf = (orgId: string) => {
    const row = within(within(screen.getByTestId('responsive-table-desktop')).getByTestId(`org-board-table-row-${orgId}`));
    fireEvent.click(row.getByRole('button', { name: /actions/i }));
    return within(screen.getByRole('menu'));
  };
  it.each([
    ['organizations:write', [...READ, 'organizations:write'], true],
    ['the read permission alone', READ, false],
    ['permissions not loaded yet', undefined, false],
  ] as const)('the row menu, with %s', async (_name, permissions, offered) => {
    signIn(permissions && [...permissions]);
    mockBoardApi(fetchMock, { archivedOrgs: [ARCHIVED_ORG] });
    render(<OrganizationsBoardPage />);
    await settle();
    const live = menuOf(ALPHA.id);
    expect(live.getByTestId(/^org-board-action-openRecord-/)).toBeInTheDocument();
    expect(live.queryByTestId(/^org-board-action-archive-/) !== null).toBe(offered);
    expect(live.queryByTestId(/^org-board-action-merge-/) !== null).toBe(offered);
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

    fireEvent.click(screen.getByTestId('org-board-filter-archived'));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    const archived = menuOf(ARCHIVED_ORG.id);
    expect(archived.getByTestId(/^org-board-action-openRecord-/)).toBeInTheDocument();
    expect(archived.queryByTestId(/^org-board-action-restore-/) !== null).toBe(offered);
  });
});
