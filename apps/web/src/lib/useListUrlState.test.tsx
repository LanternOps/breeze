import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ListPageSize } from '@breeze/shared';
import { parseListHash } from '@/components/shared/list';
import { useListUrlState } from './useListUrlState';

const TABS = ['one', 'two'] as const;
const FILTERS = { os: ['windows', 'linux'] } as const;

function Harness({ scope = 'org-1', pageSizes }: { scope?: string | null; pageSizes?: readonly ListPageSize[] }) {
  const list = useListUrlState({ tabs: TABS, filters: FILTERS, scope, pageSizes });
  return (
    <div>
      <output data-testid="state">
        {JSON.stringify([list.ready, list.search, list.filters.os ?? null, list.page, list.pageSize])}
      </output>
      <input aria-label="search" value={list.search} onChange={(e) => list.setSearch(e.target.value)} />
      <button onClick={() => list.setFilter('os', 'linux')}>linux</button>
      <button onClick={() => list.setPage(4)}>page 4</button>
      <button onClick={() => list.setPageSize(25)}>size 25</button>
      <button onClick={list.clear}>clear</button>
    </div>
  );
}

const state = () => JSON.parse(screen.getByTestId('state').textContent!);
const type = (value: string) => fireEvent.change(screen.getByLabelText('search'), { target: { value } });

describe('useListUrlState', () => {
  beforeEach(() => {
    window.location.hash = '';
  });

  it('reads the list state of a link, and ignores values it does not know', () => {
    window.history.replaceState(null, '', '#two&q=front%20desk&os=linux&page=3&size=25');
    const { unmount } = render(<Harness />);
    expect(state()).toEqual([true, 'front desk', 'linux', 3, 25]);
    expect(screen.getByLabelText('search')).toHaveValue('front desk');
    unmount();
    window.history.replaceState(null, '', '#two&os=beos&page=x&size=7');
    render(<Harness />);
    expect(state()).toEqual([true, '', null, 1, 50]);
  });

  it('writes a filter and a page into the link, keeping the tab, and starts another filter at page 1', () => {
    window.history.replaceState(null, '', '#two');
    render(<Harness />);
    fireEvent.click(screen.getByText('page 4'));
    expect(window.location.hash).toBe('#two&page=4');
    fireEvent.click(screen.getByText('linux'));
    expect(state()).toEqual([true, '', 'linux', 1, 50]);
    expect(window.location.hash).toBe('#two&os=linux');
    fireEvent.click(screen.getByText('page 4'));
    fireEvent.click(screen.getByText('size 25'));
    expect(state()).toEqual([true, '', 'linux', 1, 25]);
  });

  it('starts a search at page 1, cuts it to what the routes take, and clears it with the filters', () => {
    render(<Harness />);
    fireEvent.click(screen.getByText('linux'));
    fireEvent.click(screen.getByText('page 4'));
    type('alpha, b');
    expect(state()).toEqual([true, 'alpha, b', 'linux', 1, 50]);
    expect(window.location.hash).toBe('#q=alpha%2C%20b&os=linux');
    type('x'.repeat(130));
    expect(state()[1]).toHaveLength(100);
    // Never half a character: the link could not hold it.
    type(`${'x'.repeat(99)}😀`);
    expect(state()[1]).toBe('x'.repeat(99));
    fireEvent.click(screen.getByText('clear'));
    expect(state()).toEqual([true, '', null, 1, 50]);
    expect(window.location.hash).toBe('');
  });

  it('goes to page 1 when the organization changes, but not when it becomes known', () => {
    window.history.replaceState(null, '', '#two&os=linux&page=3');
    const { rerender } = render(<Harness scope={null} />);
    rerender(<Harness scope="org-1" />);
    expect(state()[3]).toBe(3);
    rerender(<Harness scope="org-2" />);
    expect(state()).toEqual([true, '', 'linux', 1, 50]);
    expect(window.location.hash).toBe('#two&os=linux');
  });

  it('takes only the page sizes that the route has', () => {
    window.history.replaceState(null, '', '#size=200');
    render(<Harness pageSizes={[10, 25, 50, 100]} />);
    expect(state()[4]).toBe(100);
  });

  it.each(['page=1e2&size=500', 'page=0x10&size=2e1', 'page=+3&size=25', 'page=07&size=050', 'page=9007199254740993&size=0', 'q=a,b&page=2,3', 'page=4&size=200'])(
    'reads a link as every other list does: %s',
    (link) => {
      window.history.replaceState(null, '', `#two&${link}`);
      render(<Harness />);
      const { search, page, pageSize } = parseListHash(`#two&${link}`, { knownTabs: TABS });
      expect(state()).toEqual([true, search, null, page, pageSize ?? 50]);
    },
  );

  it('keeps the keys of other parts of the page', () => {
    window.history.replaceState(null, '', '#two&site=s1&sort=name.asc');
    render(<Harness />);
    fireEvent.click(screen.getByText('page 4'));
    expect(parseListHash(window.location.hash, { knownTabs: TABS })).toMatchObject({ page: 4, sort: { key: 'name', dir: 'asc' } });
    expect(window.location.hash).toContain('site=s1');
  });

  it('follows the link when it changes under the list', async () => {
    render(<Harness />);
    window.location.hash = '#q=beta&page=2';
    await waitFor(() => expect(state()).toEqual([true, 'beta', null, 2, 50]));
    expect(screen.getByLabelText('search')).toHaveValue('beta');
  });

  it('takes a filter whose values are ids: the test decides which it reads', () => {
    const filters = { owner: (value: string) => /^o\d+$/.test(value) };
    const Ids = () => <output data-testid="state">{JSON.stringify(useListUrlState({ tabs: TABS, filters, scope: 'org-1' }).filters)}</output>;
    window.history.replaceState(null, '', '#two&owner=o12');
    const { unmount } = render(<Ids />);
    expect(state()).toEqual({ owner: 'o12' });
    unmount();
    window.history.replaceState(null, '', '#two&owner=nobody');
    render(<Ids />);
    expect(state()).toEqual({});
  });
});
