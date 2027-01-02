/** What an action takes of the ticks when its answer comes, through the third argument of `run`. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../../stores/auth';
import { ObjectList } from './ObjectList';
import type { ListColumn, ListSource, RowTicks } from './types';

vi.mock('../Toast', () => ({ showToast: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({ saveListPreferences: vi.fn((_id: string, prefs: unknown) => Promise.resolve(prefs)) }));

interface Fruit { id: string; name: string }
interface Query { page: number }
const ROWS: Fruit[] = Array.from({ length: 60 }, (_, i) => ({ id: `f${i + 1}`, name: `Fruit ${i + 1}` }));
const COLUMNS: ListColumn<Fruit>[] = [{ id: 'name', label: 'Name', cell: (row) => row.name, locked: true, card: 'title', exportValue: (row) => row.name }];
const STATIC: ListSource<Fruit, Query> = { kind: 'static', whole: true, rows: ROWS };
const SERVER: ListSource<Fruit, Query> = {
  kind: 'server',
  toServerQuery: ({ page }) => ({ page }),
  load: async ({ page }) => ({ rows: ROWS.slice((page - 1) * 50, page * 50), total: 60 }),
};

let ticks: RowTicks<Query>;
let query: Query | null;
function List({ source, selectionKey }: { source: ListSource<Fruit, Query>; selectionKey?: string }) {
  return (
    <ObjectList<Fruit, Query>
      listId="test.ticks" label="Fruits" object="fruits" columns={COLUMNS} defaultColumns={['name']}
      source={source} getRowId={(row) => row.id} getRowLabel={(row) => row.name} testId="fruit" selectionKey={selectionKey}
      actions={[{
        id: 'eat', label: 'Eat', surfaces: ['bulk'], appliesTo: () => true,
        run: async (targets, _rows, given) => { ticks = given!; query = targets.mode === 'matching' ? targets.query : null; },
      }]}
    />
  );
}
const tick = async (n: number) => { fireEvent.click(await screen.findByTestId(`fruit-table-select-f${n}`)); };
const eat = () => act(async () => { fireEvent.click(screen.getByTestId('fruit-bulk-action-eat')); });
const count = () => screen.queryByTestId('fruit-bulk-count')?.textContent ?? null;

beforeEach(() => {
  window.history.replaceState(null, '', '/fruits');
  useAuthStore.setState({ user: { id: 'u1' } as never, preferencesUnread: false });
});
afterEach(() => { cleanup(); useAuthStore.setState({ user: null }); });

it('the done rows lose their tick, also on another page; the refused ones, and one ticked meanwhile, keep it', async () => {
  render(<List source={STATIC} />);
  for (const n of [1, 2, 3]) await tick(n);
  fireEvent.click(screen.getByTestId('fruit-pager-next'));
  await eat();
  await tick(55);
  let kept = 0;
  act(() => { kept = ticks.finish({ rowIds: ['f1', 'f2'] }, ['f3']); });
  expect(kept).toBe(1);
  await waitFor(() => expect(count()).toBe('2 selected'));
  expect(await screen.findByTestId('fruit-table-select-f55')).toBeChecked();
});

it('counts only the refused rows that are ticked still, and none once the list is gone', async () => {
  const { unmount } = render(<List source={STATIC} />);
  for (const n of [1, 2, 3]) await tick(n);
  await eat();
  await tick(3);
  let kept = 0;
  act(() => { kept = ticks.finish({ rowIds: ['f1'] }, ['f2', 'f3']); });
  expect(kept).toBe(1);
  unmount();
  expect(ticks.finish({ rowIds: [] }, ['f2'])).toBe(0);
});

it('of "all matching" the done rows are left out, and a selection made since is not counted', async () => {
  render(<List source={SERVER} />);
  await screen.findByTestId('fruit-table-select-f1');
  fireEvent.click(screen.getByTestId('fruit-table-select-page'));
  fireEvent.click(await screen.findByTestId('fruit-select-all-matching'));
  await eat();
  const asked = { query: query!, whole: false };
  let kept = 0;
  act(() => { kept = ticks.finish({ rowIds: ['f1', 'f2'], matching: asked }, ['f60']); });
  expect(kept).toBe(1);
  await waitFor(() => expect(count()).toContain('58'));
  expect(ticks.finish({ rowIds: [], matching: { query: { page: 9 }, whole: false } }, ['f60'])).toBe(0);
});
