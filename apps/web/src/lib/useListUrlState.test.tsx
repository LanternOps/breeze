import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useListUrlState } from './useListUrlState';

const TABS = ['one', 'two'] as const;
const FILTERS = { os: ['windows', 'linux'] } as const;

function Harness() {
  const list = useListUrlState({ tabs: TABS, filters: FILTERS });
  return (
    <div>
      <output data-testid="state">
        {JSON.stringify([list.ready, list.search, list.filters.os ?? null, list.page, list.pageSize])}
      </output>
      <input aria-label="search" value={list.searchText} onChange={(e) => list.setSearchText(e.target.value)} />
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
  afterEach(() => vi.useRealTimers());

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

  it('searches once typing pauses, from page 1, and clears at once', async () => {
    vi.useFakeTimers();
    render(<Harness />);
    fireEvent.click(screen.getByText('page 4'));
    type('al');
    act(() => void vi.advanceTimersByTime(200));
    type('alpha ');
    act(() => void vi.advanceTimersByTime(200));
    expect(state()[1]).toBe('');
    act(() => void vi.advanceTimersByTime(100));
    expect(state()).toEqual([true, 'alpha', null, 1, 50]);
    // What is typed stays as typed.
    expect(screen.getByLabelText('search')).toHaveValue('alpha ');
    expect(window.location.hash).toBe('#q=alpha');
    fireEvent.click(screen.getByText('clear'));
    expect(state()).toEqual([true, '', null, 1, 50]);
    expect(screen.getByLabelText('search')).toHaveValue('');
    act(() => void vi.advanceTimersByTime(1000));
    expect(window.location.hash).toBe('');
  });

  it('follows the link when it changes under the list', async () => {
    render(<Harness />);
    window.location.hash = '#q=beta&page=2';
    await waitFor(() => expect(state()).toEqual([true, 'beta', null, 2, 50]));
    expect(screen.getByLabelText('search')).toHaveValue('beta');
  });
});
