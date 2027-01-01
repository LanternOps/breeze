import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import '@/lib/i18n';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import UsersPage from './UsersPage';
import { openMenu } from './settingsListTestKit';

// #12683: "Move to organization…" on the partner's Users page.

vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()),
  fetchWithAuth: vi.fn(),
  handleSessionExpired: vi.fn(),
}));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({
  ...(await orig<typeof import('../shared/ResponsiveTable')>()),
  ResponsiveTable: ({ table }: { table: ReactNode }) => table,
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));
vi.mock('@/lib/navigation', () => ({ navigateTo: vi.fn() }));
const state = vi.hoisted(() => ({ full: true, granted: new Set<string>() }));
vi.mock('@/lib/fullPartnerAccess', () => ({ useFullPartnerAccess: () => state.full }));
vi.mock('@/lib/permissions', async (orig) => ({
  ...(await orig<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => state.granted.has(`${r}:${a}`) }),
}));

const ME = { id: 'u-me', name: 'Morgan', email: 'morgan@example.com', status: 'active' };
const PAT = { id: 'u-pat', name: 'Pat Example', email: 'pat@example.com', status: 'active' };
const ORG = { id: 'org-1', name: 'Acme Dental', status: 'active' };
const ROLE = { id: 'role-admin', name: 'Org Admin', scope: 'organization' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let team: () => Response | Promise<Response>;
let answer: () => Response;
const listReads = () => vi.mocked(fetchWithAuth).mock.calls.filter(([path]) => path === '/users').length;

beforeEach(() => {
  state.full = true;
  state.granted = new Set(['users:invite', 'users:delete']);
  useAuthStore.setState({ user: { id: ME.id, email: ME.email } as never });
  team = () => json({ data: [ME, PAT] });
  answer = () => json({ success: true });
  vi.mocked(fetchWithAuth).mockReset();
  vi.mocked(fetchWithAuth).mockImplementation(async (path, init) => {
    if (init?.method === 'POST') return answer();
    if (path === '/users') return team();
    if (String(path).startsWith('/orgs/organizations')) return json({ data: [ORG], pagination: { page: 1, limit: 100, total: 1 } });
    return json({ data: [ROLE] });
  });
});

async function move() {
  openMenu('user-menu-u-pat');
  await userEvent.click(await screen.findByTestId('user-move-to-org-u-pat'));
  await screen.findByRole('option', { name: 'Acme Dental' });
  await userEvent.selectOptions(screen.getByTestId('move-user-org'), ORG.id);
  await screen.findByRole('option', { name: 'Org Admin' });
  await userEvent.selectOptions(screen.getByTestId('move-user-role'), ROLE.id);
  await userEvent.click(screen.getByTestId('move-user-submit'));
}

describe('UsersPage — move to an organization', () => {
  it('moves a colleague and takes them off the list', async () => {
    render(<UsersPage />);
    await screen.findByText('Pat Example');
    team = () => json({ data: [ME] });
    await move();
    await waitFor(() => expect(screen.queryByText('Pat Example')).toBeNull());
    expect(screen.queryByTestId('move-user-dialog')).toBeNull();
    expect(screen.getByText('Morgan')).toBeInTheDocument();
  });

  it.each([
    ['the list is read again', () => json({ data: [ME, PAT] })],
    ['the list cannot be read either', () => json({}, 500)],
  ])('keeps the dialog and what it says when the answer is lost and %s', async (_case, reread) => {
    answer = () => json({ error: 'boom' }, 500);
    render(<UsersPage />);
    await screen.findByText('Pat Example');
    const before = listReads();
    // Slow, as a real one is: a page that shows its spinner meanwhile would take the dialog down.
    team = () => new Promise((resolve) => { setTimeout(() => resolve(reread()), 50); });
    await move();
    expect(await screen.findByTestId('move-user-error')).toHaveTextContent('may already have been moved');
    await waitFor(() => expect(listReads()).toBe(before + 1));
    await act(() => new Promise((done) => { setTimeout(done, 100); }));
    expect(screen.getByTestId('move-user-error')).toBeInTheDocument();
    expect(screen.getByTestId('move-user-org')).toHaveValue(ORG.id);
  });

  it.each<[string, () => void]>([
    ['access to every organization', () => { state.full = false; }],
    ['users:invite', () => state.granted.delete('users:invite')],
    ['users:delete', () => state.granted.delete('users:delete')],
  ])('is not offered without %s', async (_case, restrict) => {
    restrict();
    render(<UsersPage />);
    await screen.findByText('Pat Example');
    openMenu('user-menu-u-pat');
    expect(screen.queryByTestId('user-move-to-org-u-pat')).toBeNull();
  });
});
