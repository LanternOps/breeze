import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { useAuthStore } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';
import { ObjectList } from './ObjectList';
import { encodeListFilter } from './listFilterCodec';
import type { ListQueryState } from './types';

vi.mock('../../../lib/listPreferences', () => ({ saveListPreferences: vi.fn(async () => undefined) }));

// The empty text speaks of the person's filter only when there is one beside what the list starts with.

const START: FilterCondition = { field: 'state', operator: 'equals', value: 'open' };
const OTHER: FilterCondition = { field: 'kind', operator: 'equals', value: 'apple' };
const and = (...conditions: FilterCondition[]): FilterConditionGroup => ({ operator: 'AND', conditions });

const source = {
  kind: 'server' as const,
  supports: () => ({ ok: true as const }),
  toServerQuery: (state: ListQueryState) => state,
  load: async () => ({ rows: [], total: 0 }),
};
const show = (filter: FilterConditionGroup, implied?: readonly FilterCondition[]) => {
  window.history.replaceState(null, '', `/fruit#filters=${encodeURIComponent(encodeListFilter(filter)!)}`);
  render(
    <ObjectList<{ id: string }, ListQueryState>
      listId="fruit" label="Fruit" object="fruits" testId="list" columns={[{ id: 'id', label: 'Id', cell: (row) => row.id, locked: true, card: 'title' }]}
      defaultColumns={['id']} source={source} getRowId={(row) => row.id} getRowLabel={(row) => row.id} impliedConditions={implied}
      states={{ empty: <p>nothing yet</p>, noMatch: <p>nothing matches</p> }}
    />,
  );
};

beforeEach(() => {
  window.localStorage.clear();
  useAuthStore.setState({ user: { id: 'u1', email: 'u@example.test', name: 'U', permissions: [{ resource: '*', action: '*' }] } } as never);
  useOrgStore.setState({ currentOrgId: null, allOrgs: true, error: null, organizationsLoaded: true, organizations: [] } as never);
});
afterEach(cleanup);

it.each([
  ['only what the list starts with', and(START), [START], 'nothing yet'],
  ['another condition beside it', and(START, OTHER), [START], 'nothing matches'],
  ['a list that names none', and(START), undefined, 'nothing matches'],
] as const)('%s', async (_name, filter, implied, text) => {
  show(filter, implied);
  expect(await screen.findByText(text)).toBeInTheDocument();
});
