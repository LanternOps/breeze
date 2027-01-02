/**
 * Who is offered what on the PSA connections page. Its routes ask for
 * organizations:write (create, edit, test, pause, delete), and the company
 * import for sites:write as well and for the right to manage for all
 * organizations, whoever owns the connection. Reading asks for organizations:read.
 */
import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PsaConnectionsPage from './PsaConnectionsPage';
import { useAuthStore } from '@/stores/auth';
import { psaEdit, psaRow, psaRowAction, tokensOf } from './psaListTestKit';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/stores/auth')>()),
  fetchWithAuth: fetchMock,
}));

const CONNECTION = { id: 'c-1', name: 'Service desk', provider: 'connectwise', status: 'active', ownerScope: 'organization', createdAt: '2026-09-01T00:00:00.000Z' };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
type Person = { scope?: 'partner' | 'organization' | 'system'; canManagePartnerWide?: boolean };
const signIn = (permissions: readonly string[] | undefined, { scope = 'partner', ...user }: Person = { canManagePartnerWide: true }) => useAuthStore.setState({
  tokens: tokensOf(scope),
  user: { id: 'u-1', ...user, permissions: permissions?.map((key) => ({ resource: key.split(':')[0], action: key.split(':')[1] })) } as never,
});
const WRITES = ['Edit', 'Pause', 'Delete'];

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
    const row = await psaRow('Service desk');
    expect(screen.queryByRole('button', { name: 'Add connection' }) !== null).toBe(write);
    for (const name of WRITES) expect(psaRowAction(row, name) !== null, name).toBe(write);
    expect(psaRowAction(row, 'Import companies') !== null).toBe(importing);
    // A column of actions without one goes away; the row stays.
    expect(within(row.closest('table')!).queryByRole('columnheader', { name: /actions/i }) !== null).toBe(write);
    expect(row).toHaveTextContent('ConnectWise');
    expect(row).toHaveTextContent('Active');
  });
});

describe('Import companies', () => {
  const ALL = ['organizations:read', 'organizations:write', 'sites:write'];
  it.each<[string, Person, boolean]>([
    ['a partner user who manages for all organizations', { scope: 'partner', canManagePartnerWide: true }, true],
    ['a system user', { scope: 'system', canManagePartnerWide: true }, true],
    ['a partner user with selected organizations', { scope: 'partner', canManagePartnerWide: false }, false],
    ['a partner user of whom that is not known yet', { scope: 'partner' }, false],
    ['an organization user', { scope: 'organization', canManagePartnerWide: true }, false],
  ])('for %s, on a connection of one organization', async (_name, person, offered) => {
    signIn(ALL, person);
    render(<PsaConnectionsPage />);
    const row = await psaRow('Service desk');
    expect(psaRowAction(row, 'Import companies') !== null).toBe(offered);
    // Managing the connection itself is another question.
    for (const name of WRITES) expect(psaRowAction(row, name), name).not.toBeNull();
  });

  it('is not there, not even off, on a connection of all organizations that the person may not change', async () => {
    fetchMock.mockImplementation(async (url: string) => json({ data: url === '/psa/connections' ? [{ ...CONNECTION, ownerScope: 'partner' }] : [] }));
    signIn(ALL, { canManagePartnerWide: false });
    render(<PsaConnectionsPage />);
    const row = await psaRow('Service desk');
    expect(psaRowAction(row, 'Import companies')).toBeNull();
    expect(psaRowAction(row, 'Delete')).not.toBeNull();
  });
});

it('Test connection is reached through Edit, with organizations:write', async () => {
  signIn(['organizations:read', 'organizations:write']);
  render(<PsaConnectionsPage />);
  fireEvent.click(await psaEdit());
  expect(await screen.findByTestId('psa-test-connection')).toBeInTheDocument();
});

describe.each([['standalone', false], ['embedded', true]] as const)('a person who may not read the connections, %s', (_where, embedded) => {
  const refused = () => {
    expect(screen.getByTestId('psa-access-denied')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add connection' })).toBeNull();
  };

  it('gets "no access" at once, and nothing is asked', async () => {
    signIn(['devices:read']);
    render(<PsaConnectionsPage embedded={embedded} />);
    refused();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gets "no access" from a refusal of the server, whether the permissions are known or not', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: 'Permission denied' }), { status: 403 }));
    signIn(['organizations:read']);
    const { unmount } = render(<PsaConnectionsPage embedded={embedded} />);
    await screen.findByTestId('psa-access-denied');
    refused();
    unmount();

    signIn(undefined);
    render(<PsaConnectionsPage embedded={embedded} />);
    expect(screen.queryByTestId('psa-access-denied')).toBeNull();
    await screen.findByTestId('psa-access-denied');
    refused();
  });

  it('a failed read is still one to try again', async () => {
    let answer = () => new Response('{}', { status: 500 });
    fetchMock.mockImplementation(async (url: string) => (url === '/psa/connections' ? answer() : json({ data: [] })));
    signIn(['organizations:read']);
    render(<PsaConnectionsPage embedded={embedded} />);
    const again = await screen.findByRole('button', { name: /try again/i });
    answer = () => json({ data: [CONNECTION] });
    fireEvent.click(again);
    expect(await psaRow('Service desk')).toBeInTheDocument();
  });
});
