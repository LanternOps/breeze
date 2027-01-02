/** The real shared list inside a tab: what it writes to the hash survives a tab change, and nothing else does. */
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));
vi.mock('../../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { supportsAnyFilter } from '../filter/types';
import { ObjectList } from '../list/ObjectList';
import type { ListColumn, ListQueryState, Page } from '../list/types';
import { RecordPage } from './RecordPage';
import type { RecordContext, RecordTab } from './types';

interface Fruit { id: string; name: string }
const COLUMNS: ListColumn<Fruit>[] = [{ id: 'name', label: 'Name', cell: (row) => row.name, sortKey: 'name', locked: true, card: 'title' }];
const FILTER = { operator: 'AND' as const, conditions: [{ field: 'name', operator: 'contains' as const, value: 'pear' }] };
const queries: ListQueryState[] = [];
const source = {
  kind: 'server' as const,
  supports: supportsAnyFilter,
  toServerQuery: (state: ListQueryState) => state,
  load: async (query: ListQueryState): Promise<Page<Fruit>> => {
    queries.push(query);
    const all = [{ id: '1', name: 'Apple' }, { id: '2', name: 'Pear' }];
    const rows = query.filter ? all.filter((f) => f.name === 'Pear') : all;
    return { rows, total: rows.length };
  },
};
let ctx: RecordContext<object>;
const tabs = (_r: object, c: RecordContext<object>): RecordTab<object>[] => ((ctx = c), [
  { id: 'overview', label: 'Overview', icon: null, render: () => <p data-testid="overview" /> },
  {
    id: 'fruit',
    label: 'Fruit',
    icon: null,
    render: () => (
      <ObjectList<Fruit, ListQueryState>
        listId="record.fruit"
        label="Fruit"
        object="fruits"
        columns={COLUMNS}
        defaultColumns={['name']}
        source={source}
        getRowId={(row) => row.id}
        getRowLabel={(row) => row.name}
        hashPrefix="fruit"
        testId="fruit-list"
        toolbar={(api) => <button type="button" onClick={() => api.setFilter(FILTER)}>Only pears</button>}
      />
    ),
  },
]);

beforeEach(() => {
  queries.length = 0;
  window.localStorage.clear();
  window.history.replaceState(null, '', '/x#fruit');
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});

it('filter, change tab, come back: the list is filtered, from its first request', async () => {
  render(
    <RecordPage<object>
      kind="site" id="a" object="thing" home={{ href: '/', label: 'Home' }} testId="rec" record={{}} status="ready"
      breadcrumbs={() => []} header={() => ({ title: 'Thing', scope: { orgId: null }, actions: [] })} tabs={tabs}
    />,
  );
  expect(await screen.findAllByText('Apple')).not.toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Only pears' }));
  await waitFor(() => expect(screen.queryAllByText('Apple')).toHaveLength(0));
  const filtered = window.location.hash;
  expect(filtered).toMatch(/^#fruit&.*fruit\.filters=/);

  await act(async () => ctx.openTab('overview'));
  expect(screen.getByTestId('overview')).toBeInTheDocument();
  expect(window.location.hash).toBe(filtered.replace('#fruit', '#overview'));

  queries.length = 0;
  await act(async () => ctx.openTab('fruit'));
  expect(await screen.findAllByText('Pear')).not.toHaveLength(0);
  expect(screen.queryAllByText('Apple')).toHaveLength(0);
  expect(queries[0]!.filter).toEqual(FILTER);
  expect(queries.every((q) => q.filter !== null)).toBe(true);
  expect(window.location.hash).toBe(filtered);
});
