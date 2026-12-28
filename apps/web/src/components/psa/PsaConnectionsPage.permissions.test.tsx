/**
 * Who is offered what on the PSA connections page. Its routes ask for
 * organizations:write (create, edit, test, pause, delete), and the company
 * import for sites:write as well. Reading asks for organizations:read.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PsaConnectionsPage from './PsaConnectionsPage';
import { useAuthStore } from '@/stores/auth';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const CONNECTION = { id: 'c-1', name: 'Service desk', provider: 'connectwise', status: 'active', ownerScope: 'organization', createdAt: '2026-09-01T00:00:00.000Z' };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const signIn = (permissions: readonly string[] | undefined) => useAuthStore.setState({
  user: { id: 'u-1', permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
});
const WRITES = ['psa-connection-edit', 'psa-connection-toggle', 'psa-connection-delete'];

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/psa/connections') return json({ data: [CONNECTION] });
    if (url === '/psa/connections/c-1') return json({ data: { ...CONNECTION, credentials: {}, settings: {} } });
    return json({ data: [] });
  });
});

describe.each([['standalone', false], ['embedded', true]] as const)('PSA connections, %s', (_where, embedded) => {
  it.each([
    ['organizations:write and sites:write', ['organizations:read', 'organizations:write', 'sites:write'], true, true],
    ['organizations:write alone', ['organizations:read', 'organizations:write'], true, false],
    ['the read permission alone', ['organizations:read'], false, false],
    ['permissions not loaded yet', undefined, false, false],
  ] as const)('%s', async (_name, permissions, write, importing) => {
    signIn(permissions);
    render(<PsaConnectionsPage embedded={embedded} />);
    const row = (await screen.findByText('Service desk')).closest('tr')!;
    expect(screen.queryByRole('button', { name: 'Add connection' }) !== null).toBe(write);
    for (const id of WRITES) expect(screen.queryByTestId(id) !== null, id).toBe(write);
    expect(screen.queryByTestId('psa-connection-import-companies') !== null).toBe(importing);
    // A column of actions without one goes away; the row stays.
    expect(within(row.closest('table')!).queryByRole('columnheader', { name: 'Actions' }) !== null).toBe(write);
    expect(row).toHaveTextContent('ConnectWise');
    expect(row).toHaveTextContent('Active');
  });
});

it('Test connection is reached through Edit, with organizations:write', async () => {
  signIn(['organizations:read', 'organizations:write']);
  render(<PsaConnectionsPage />);
  fireEvent.click(await screen.findByTestId('psa-connection-edit'));
  expect(await screen.findByTestId('psa-test-connection')).toBeInTheDocument();
});
