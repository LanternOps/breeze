/** The variables as the shared list draws them, for a signed-in person. */
import '@/lib/i18n';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import TenantVariablesPage from './TenantVariablesPage';
import { pressVariable, shownIds } from './settingsListTestKit';
import { useAuthStore } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (orig) => ({ ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: fetchMock }));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

const HIDDEN = 'not-to-be-shown';
const variable = (n: number, over: object = {}) => ({
  id: `v-${n}`, key: `key_${String(n).padStart(2, '0')}`, value: 'plain', isSecret: false, description: `about ${n}`, ownerScope: 'organization',
  orgId: 'org-a', orgName: 'Acme North', partnerId: null, version: 1, createdAt: '2026-08-11T00:00:00Z', updatedAt: '2026-08-11T00:00:00Z', ...over,
});
let variables: ReturnType<typeof variable>[];

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/settings/variables');
  useAuthStore.setState({ user: { id: 'u1', permissions: [{ resource: '*', action: '*' }] } as never, preferencesUnread: false });
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false } as never);
  variables = Array.from({ length: 60 }, (_, i) => variable(i + 1));
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'DELETE') variables = variables.filter(({ id }) => !url.endsWith(id));
    if (url.endsWith('/usage')) return new Response(JSON.stringify({ data: { scripts: [], totalScripts: 0 } }));
    return new Response(JSON.stringify({ data: variables }));
  });
});

describe('variables: the shared list', () => {
  it('the address of the page alone shows every variable, in the order of the server', async () => {
    render(<TenantVariablesPage />);
    await screen.findByTestId('tenant-variables-table');
    expect(screen.getByTestId('tenant-variables-pager-range')).toHaveTextContent('1–50 of 60');
    expect(shownIds('tenant-variables')[0]).toBe('v-1');
  });

  it('a secret says that it is one, on a phone too, and its value is nowhere on the page', async () => {
    // The server sends no value of a secret; the page would not show one either.
    variables = [variable(1, { isSecret: true, value: HIDDEN })];
    const { container } = render(<TenantVariablesPage />);
    const card = await screen.findByTestId('tenant-variables-cards-card-v-1');
    for (const place of [card, screen.getByTestId('tenant-variables-table-row-v-1')]) {
      expect(within(place).getByText('Secret')).toBeInTheDocument();
      expect(within(place).getByText('about 1')).toBeInTheDocument();
    }
    expect(container.innerHTML).not.toContain(HIDDEN);
    expect(within(card).getByRole('button', { name: /^Edit: / })).toBeInTheDocument();
  });

  it('a delete keeps the page, the order and the search', async () => {
    window.history.replaceState(null, '', '/settings/variables#sort=key.desc');
    render(<TenantVariablesPage />);
    fireEvent.change(await screen.findByTestId('tenant-variables-filter-search'), { target: { value: 'key_' } });
    fireEvent.click(screen.getByTestId('tenant-variables-pager-next'));
    expect(shownIds('tenant-variables')).toEqual(['v-10', 'v-9', 'v-8', 'v-7', 'v-6', 'v-5', 'v-4', 'v-3', 'v-2', 'v-1']);
    await pressVariable('delete', 'key_05');
    await waitFor(() => expect(screen.getByTestId('tenant-variable-delete-confirm')).toHaveAttribute('aria-disabled', 'false'));
    expect(screen.getByTestId('tenant-variable-delete-dialog')).toHaveTextContent('key_05');
    expect(screen.getByTestId('tenant-variable-delete-confirm')).toHaveTextContent(/^Delete$/);
    fireEvent.click(screen.getByTestId('tenant-variable-delete-confirm'));
    await waitFor(() => expect(shownIds('tenant-variables')).toEqual(['v-10', 'v-9', 'v-8', 'v-7', 'v-6', 'v-4', 'v-3', 'v-2', 'v-1']));
    expect(screen.getByTestId('tenant-variables-filter-search')).toHaveValue('key_');
    expect(window.location.href).not.toContain('key_');
  });
});
