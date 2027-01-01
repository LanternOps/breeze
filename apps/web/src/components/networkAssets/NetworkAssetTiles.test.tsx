import { act, fireEvent, render, screen } from '@testing-library/react';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';
import { useListFilterHash, type ListFilterHashState } from '../shared/filter/useListFilterHash';
import { encodeListFilter, parseListHash } from '../shared/list/useListHashState';
import { NetworkAssetTiles, type AssetTile } from './NetworkAssetTiles';
import { networkAssetSupports } from './networkAssetSource';

const and = (...conditions: FilterCondition[]): FilterConditionGroup => ({ operator: 'AND', conditions });
const where = (field: string, operator: string, value: unknown) => ({ field, operator, value }) as FilterCondition;
const PENDING = and(where('approval', 'equals', 'pending'));
const SWITCH = and(where('type', 'equals', 'switch'));

const TILES: AssetTile[] = [
  { id: 'all', label: 'Everything', count: 1234, filter: null },
  { id: 'pending', label: 'Pending', count: 3, filter: PENDING, tone: 'destructive' },
  { id: 'approved', label: 'Approved', count: null, filter: and(where('approval', 'equals', 'approved')) },
];

let state!: ListFilterHashState;
function Page({ tiles = TILES }: { tiles?: AssetTile[] }) {
  state = useListFilterHash({ hashPrefix: 'assets', supports: networkAssetSupports });
  return <NetworkAssetTiles tiles={tiles} filterState={state} />;
}
const open = (hash: string, tiles?: AssetTile[]) => {
  window.history.replaceState(null, '', `/discovery${hash}`);
  return render(<Page tiles={tiles} />);
};
const tile = (id: string) => screen.getByTestId(`network-assets-tile-${id}`);
const address = () => parseListHash(window.location.hash, { hashPrefix: 'assets' });

beforeEach(() => vi.restoreAllMocks());

describe('NetworkAssetTiles', () => {
  it('shows each number, and a missing value for one that could not be read', () => {
    open('#assets');
    expect(tile('all')).toHaveTextContent('Everything1,234');
    expect(tile('approved')).toHaveTextContent('Unknown (The number could not be loaded)');
    expect(tile('approved')).not.toHaveTextContent('0');
  });

  it('a number still being read is not called one that could not be', () => {
    open('#assets', [{ ...TILES[2]!, loading: true }]);
    expect(tile('approved')).toHaveTextContent('Loading');
    expect(tile('approved')).not.toHaveTextContent('could not');
    fireEvent.click(tile('approved'));
    expect(address().filter).toEqual(TILES[2]!.filter);
  });

  it('a press replaces filter and search in one write and goes to page 1; the tab and the site stay', () => {
    open(`#assets/site/s-1&assets.filters=${encodeListFilter(SWITCH)}&assets.q=core&assets.page=3`);
    const writes = vi.spyOn(window.history, 'replaceState');
    fireEvent.click(tile('pending'));
    expect(writes).toHaveBeenCalledTimes(1);
    expect(address()).toMatchObject({ filter: PENDING, search: '', page: 1 });
    expect(window.location.hash).toMatch(/^#assets\/site\/s-1&/);
  });

  it('one without its number still filters', () => {
    open('#assets');
    fireEvent.click(tile('approved'));
    expect(address().filter).toEqual(TILES[2]!.filter);
  });

  it('is pressed only while the list shows exactly its rows', () => {
    open('#assets');
    const pressed = () => TILES.map(({ id }) => tile(id).getAttribute('aria-pressed'));
    expect(pressed()).toEqual(['true', 'false', 'false']);
    act(() => state.setFilter(PENDING));
    expect(pressed()).toEqual(['false', 'true', 'false']);
    act(() => state.setSearch('core'));
    expect(pressed()).toEqual(['false', 'false', 'false']);
    act(() => state.replace({ filter: and(...(PENDING.conditions as FilterCondition[]), ...(SWITCH.conditions as FilterCondition[])), search: '' }));
    expect(pressed()).toEqual(['false', 'false', 'false']);
  });

  it('reads the same filter in another order of its keys as the same', () => {
    const backwards = { conditions: [{ value: 'pending', operator: 'equals', field: 'approval' }], operator: 'AND' } as unknown as FilterConditionGroup;
    open(`#assets&assets.filters=${encodeListFilter(PENDING)}`, [{ id: 'pending', label: 'Pending', count: 1, filter: backwards }]);
    expect(tile('pending')).toHaveAttribute('aria-pressed', 'true');
  });

  it('a second press clears filter and search', () => {
    open(`#assets&assets.filters=${encodeListFilter(PENDING)}`);
    fireEvent.click(tile('pending'));
    expect(address()).toMatchObject({ filter: null, search: '' });
    expect(tile('all')).toHaveAttribute('aria-pressed', 'true');
  });

  it('with a filter that cannot be read none is pressed, and a press lets it go', () => {
    open('#assets&assets.filters=nonsense');
    expect(state.held).toBe(true);
    expect(tile('all')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(tile('all'));
    expect(state.held).toBe(false);
    expect(window.location.hash).toBe('#assets');
  });

  it('a disabled one says why and is no button', () => {
    open('#assets', [
      { id: 'soon', label: 'Runs out soon', count: null, filter: PENDING, disabledReason: 'The history is too long' },
      { id: 'known', label: 'Known', count: 4, filter: PENDING, disabledReason: 'Not now' },
    ]);
    expect(tile('soon').tagName).toBe('DIV');
    expect(tile('soon')).toHaveTextContent('Unknown (The history is too long)');
    expect(tile('known').tagName).toBe('DIV');
    expect(tile('known')).toHaveTextContent('Known4Not now');
  });
});
