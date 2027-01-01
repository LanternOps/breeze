import '@/lib/i18n';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrgStore } from '@/stores/orgStore';
import { useWholeList, type WholeList } from './useWholeList';

let list: WholeList<string>;
const answers: Array<(rows: string[]) => void> = [];
const load = vi.fn(() => new Promise<string[]>((resolve) => { answers.push(resolve); }));
function Names({ of = 'all' }: { of?: string }) {
  list = useWholeList<string>(of, load, 'names');
  return <p data-testid="names">{list.source.rows.join(' ') || (list.source.loading ? 'loading' : 'none')}</p>;
}
const names = () => screen.getByTestId('names').textContent;

beforeEach(() => {
  answers.length = 0;
  load.mockClear();
  useOrgStore.setState({ currentOrgId: 'org-1', allOrgs: false });
});

describe('a list that is read whole', () => {
  it('shows nothing of the organization before after a switch, and drops its late answer', async () => {
    render(<Names />);
    await act(async () => answers[0]!(['first']));
    expect(names()).toBe('first');
    act(() => list.read.reload());
    act(() => useOrgStore.setState({ currentOrgId: 'org-2' }));
    expect(names()).toBe('loading');
    await act(async () => answers[2]!(['second']));
    await act(async () => answers[1]!(['first, late']));
    expect(names()).toBe('second');
  });

  it('is read once while the organization at the top becomes known', async () => {
    useOrgStore.setState({ currentOrgId: null, allOrgs: false });
    render(<Names />);
    act(() => useOrgStore.setState({ currentOrgId: 'org-1' }));
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('holds a row from the press until the list shows what became of it', async () => {
    render(<Names />);
    await act(async () => answers[0]!(['one', 'two']));
    const send = vi.fn(async () => true);
    await act(async () => { await Promise.all([list.once('one', send), list.once('one', send)]); });
    expect(send).toHaveBeenCalledTimes(1);
    expect(names()).toBe('one two');
    expect([list.isBusy('one'), list.isBusy('two')]).toEqual([true, false]);
    await act(async () => { await list.once('one', send); });
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => answers[1]!(['two']));
    expect([names(), list.isBusy('one')]).toEqual(['two', false]);
  });

  it('lets a row go at once, and reads nothing, when the action was refused', async () => {
    render(<Names />);
    await act(async () => answers[0]!(['one']));
    await act(async () => { await list.once('one', async () => false); });
    expect(list.isBusy('one')).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
