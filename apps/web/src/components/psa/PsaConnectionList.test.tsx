import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import PsaConnectionList, { type PsaConnection } from './PsaConnectionList';
import { psaRow } from './psaListTestKit';

const CONNECTIONS = [
  { id: 'c-1', name: 'Service desk', provider: 'zendesk', status: 'active' },
  { id: 'c-2', name: 'Archive', provider: 'jira', status: 'paused' },
  { id: 'c-3', name: 'Broken one', provider: 'connectwise', status: 'error' },
] as PsaConnection[];

const names = () => within(screen.getByTestId('psa-connections-table')).getAllByRole('row').slice(1)
  .map((row) => CONNECTIONS.find(({ name }) => within(row).queryByText(name))?.name);
const search = () => screen.getByTestId('psa-connections-filter-search');

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/integrations#psa');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});

describe('the list of PSA connections', () => {
  it('finds a connection by its name or its provider, and keeps the search in the address', async () => {
    render(<PsaConnectionList connections={CONNECTIONS} />);
    await psaRow('Service desk');
    fireEvent.change(search(), { target: { value: 'zen' } });
    expect(names()).toEqual(['Service desk']);
    expect(window.location.hash).toContain('connections.q=zen');
    fireEvent.change(search(), { target: { value: 'broken' } });
    expect(names()).toEqual(['Broken one']);
  });

  it('opens a link with a status with the connections in it only', async () => {
    const first = render(<PsaConnectionList connections={CONNECTIONS} />);
    await psaRow('Service desk');
    fireEvent.click(screen.getByTestId('psa-connections-filter-add'));
    fireEvent.click(within(screen.getByTestId('psa-connections-filter-fields')).getByRole('button', { name: /Status/ }));
    expect(names()).toEqual(['Service desk']);
    first.unmount();
    render(<PsaConnectionList connections={CONNECTIONS} />);
    await psaRow('Service desk');
    expect(names()).toEqual(['Service desk']);
  });

  it('sorts by each column', async () => {
    render(<PsaConnectionList connections={CONNECTIONS} />);
    await psaRow('Service desk');
    expect(names()).toEqual(['Service desk', 'Archive', 'Broken one']);
    const sortBy = (name: string) => fireEvent.click(screen.getByTestId(`psa-connections-table-sort-${name}`));
    sortBy('connection');
    expect(names()).toEqual(['Archive', 'Broken one', 'Service desk']);
    sortBy('provider');
    expect(names()).toEqual(['Broken one', 'Archive', 'Service desk']);
  });

  it('says that nothing matches, and Clear filters brings all back', async () => {
    render(<PsaConnectionList connections={CONNECTIONS} />);
    await psaRow('Service desk');
    fireEvent.change(search(), { target: { value: 'nothing like it' } });
    expect(screen.getByTestId('psa-connections-state-no-match')).toHaveTextContent('PSA connections');
    fireEvent.click(screen.getByTestId('psa-connections-state-clear-filters'));
    expect(names()).toHaveLength(3);
  });

  it('says that there is none yet, not that none matches', async () => {
    render(<PsaConnectionList connections={[]} />);
    expect(await screen.findByTestId('psa-connections-empty')).toHaveTextContent('No PSA connections configured');
  });

  it('offers no order over a part of the connections, also not one in the address, and says how many are missing', async () => {
    window.history.replaceState(null, '', '/integrations#psa&connections.sort=connection.asc');
    render(<PsaConnectionList connections={CONNECTIONS} total={72} />);
    await psaRow('Service desk');
    expect(screen.getByTestId('psa-connections-cut')).toHaveTextContent('Showing the first 3 of 72 connections');
    expect(screen.queryByTestId('psa-connections-table-sort-connection')).toBeNull();
    expect(screen.getByTestId('psa-connections-table-sort-disabled-connection')).toHaveTextContent('cannot be sorted');
    expect(names()).toEqual(['Service desk', 'Archive', 'Broken one']);
  });

  it('draws a provider and a state it does not know by their own words', async () => {
    render(<PsaConnectionList connections={[{ id: 'x', name: 'New kind', provider: 'some_provider' as never, status: 'some_state' as never }]} onEdit={vi.fn()} />);
    const row = await psaRow('New kind');
    expect(row).toHaveTextContent('some_provider');
    expect(row).toHaveTextContent('some_state');
  });
});
