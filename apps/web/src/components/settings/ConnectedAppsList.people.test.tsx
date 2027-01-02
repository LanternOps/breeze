/** Who uses a connected app: in the list, in the question before Revoke, and in the message after it. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

const session = vi.hoisted(() => ({ canReadUsers: true }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: vi.fn(),
  registerOrgIdProvider: vi.fn(),
  useAuthStore: Object.assign((sel: (s: unknown) => unknown) => sel({ user: null }), { getState: () => ({ user: null }) }),
}));
// Each row is drawn twice, in the table and as a card; these tests read the table.
vi.mock('../shared/ResponsiveTable', async (orig) => ({...(await orig<typeof import('../shared/ResponsiveTable')>()), ResponsiveTable: ({ table }: { table: ReactNode }) => table }));

vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ can: (resource: string) => resource === 'connected_apps' || (resource === 'users' && session.canReadUsers) }),
}));
vi.mock('../shared/Toast', () => ({ showToast: vi.fn() }));

import ConnectedAppsList from './ConnectedAppsList';
import { fetchWithAuth } from '../../stores/auth';
import { showToast } from '../shared/Toast';

const fetchMock = vi.mocked(fetchWithAuth);
const ok = (payload: unknown, status = 200) => ({ ok: true, status, json: async () => payload }) as unknown as Response;
const person = (n: number, over: Record<string, unknown> = {}) => ({
  id: `u${n}`, name: `Person ${n}`, email: `p${n}@example.test`, authorized_at: null, last_used_at: null, ...over,
});
const people = (count: number) => Array.from({ length: count }, (_, i) => person(i + 1));
const app = (id: string, over: Record<string, unknown> = {}) => ({
  client_id: id, client_name: `App ${id}`, created_at: '2026-04-20T15:00:00.000Z', last_used_at: null, ...over,
});
const usedBy = (id: string, list: unknown[], count = list.length) => app(id, { authorized_by: list, authorized_by_count: count });

async function show(...clients: unknown[]) {
  fetchMock.mockResolvedValueOnce(ok({ clients }));
  render(<ConnectedAppsList />);
  await screen.findAllByRole('button', { name: /^Revoke:/ });
}
const rowOf = (name: string) => within(screen.getByText(name).closest('tr')!);
async function ask(name: string) {
  fireEvent.click(rowOf(name).getByRole('button', { name: `Revoke: ${name}` }));
  return within(await screen.findByRole('dialog'));
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  session.canReadUsers = true;
});

describe('the people of a connected app', () => {
  it('names the person who authorized it, and leads to them only when the reader may open the users', async () => {
    await show(usedBy('a', people(1)));
    expect(screen.getByRole('columnheader', { name: /Authorized by/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Person 1' })).toHaveAttribute('href', '/settings/users#u1');
  });

  it('names them as text for a reader without users:read', async () => {
    session.canReadUsers = false;
    await show(usedBy('a', people(1)));
    expect(screen.getByText('Person 1')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Person 1' })).toBeNull();
  });

  it('names two and a button for the rest, which also says how many the server did not name', async () => {
    await show(usedBy('a', people(4), 6));
    const row = rowOf('App a');
    expect(row.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Person 1', 'Person 2']);
    const more = row.getByRole('button', { name: 'Show 4 more people' });
    expect(more).toHaveTextContent('+4');
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(row.getAllByRole('listitem')).toHaveLength(4);
    expect(row.getByText('and 2 more people')).toBeInTheDocument();
    fireEvent.click(row.getByRole('button', { name: 'Show fewer' }));
    expect(row.getAllByRole('listitem')).toHaveLength(2);
  });

  it('tells two people of one name apart, and shows the address of one without a name', async () => {
    await show(usedBy('a', [person(1, { name: 'Sam' }), person(2, { name: 'Sam' })]), usedBy('b', [person(3, { name: '' })]));
    expect(screen.getByText('Sam (p1@example.test)')).toBeInTheDocument();
    expect(screen.getByText('Sam (p2@example.test)')).toBeInTheDocument();
    expect(screen.getByText('p3@example.test')).toBeInTheDocument();
  });

  it('sorts by the number of people', async () => {
    await show(usedBy('a', people(2)), usedBy('b', []), usedBy('c', people(5), 70));
    const order = () => screen.getAllByText(/^App /).map((cell) => cell.textContent);
    const header = screen.getByRole('button', { name: /Authorized by/ });
    fireEvent.click(header);
    const first = order();
    fireEvent.click(header);
    expect([first, order()]).toEqual(expect.arrayContaining([['App b', 'App a', 'App c'], ['App c', 'App a', 'App b']]));
  });

  it('the question before Revoke names the people and what they lose', async () => {
    await show(usedBy('a', people(3)));
    const dialog = await ask('App a');
    expect(dialog.getByText(/used by Person 1, Person 2,? and Person 3\..*stops within 10 minutes.*must authorize it again/)).toBeInTheDocument();
  });

  it('the question speaks of one person when it is one', async () => {
    await show(usedBy('a', people(1)));
    const text = (await ask('App a')).getByText(/used by Person 1\./);
    expect(text).toHaveTextContent('this person must authorize it again');
    expect(text).not.toHaveTextContent('each of them');
  });

  it.each([
    ['many', usedBy('a', people(6)), /6 people use it/],
    ['more than the server named', usedBy('a', people(2), 3), /3 people use it/],
  ])('the question gives their number when they are %s', async (_case, client, text) => {
    await show(client);
    const dialog = await ask('App a');
    expect(dialog.getByText(text)).toBeInTheDocument();
    expect(dialog.queryByText(/Person 1/)).toBeNull();
  });

  it('says that nobody uses an app any more, in the list and in the question', async () => {
    await show(usedBy('a', []));
    expect(rowOf('App a').getByText('Nobody uses it any more')).toBeInTheDocument();
    expect((await ask('App a')).getByText(/Nobody uses this app any more, so nobody loses access/)).toBeInTheDocument();
  });

  it.each([
    [{ affected_people: 3 }, 'Revoked access for App a. 3 people must authorize it again to use it.'],
    [{ affected_people: 1 }, 'Revoked access for App a. 1 person must authorize it again to use it.'],
    [{ affected_people: 0 }, 'Revoked access for App a. Nobody was using it any more.'],
    [{}, 'Revoked access for App a'],
  ])('after Revoke says whom it met, by the answer %j', async (answer, message) => {
    await show(usedBy('a', people(2)));
    const dialog = await ask('App a');
    fetchMock.mockResolvedValueOnce(ok(answer)).mockResolvedValueOnce(ok({ clients: [] }));
    fireEvent.click(dialog.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success', message })));
  });

  it('an older server that names nobody shows the page without the column, and asks as before', async () => {
    await show(app('a'));
    expect(screen.queryByRole('columnheader', { name: /Authorized by/ })).toBeNull();
    expect((await ask('App a')).getByText(/Their access token will stop working within 10 minutes/)).toBeInTheDocument();
  });
});
