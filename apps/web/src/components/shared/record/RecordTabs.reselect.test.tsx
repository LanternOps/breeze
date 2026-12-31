/** `clearSelectionOnReselect`: a click on the open tab is the way back from what is selected in it. */
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext: () => undefined }) }));
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { RecordPage } from './RecordPage';
import { useRecordHash } from './recordTabHash';

const at = (hash: string) => window.history.replaceState({ index: 1 }, '', `/x${hash}`);
const open = (hash: string, clearSelectionOnReselect?: boolean) => {
  at(hash);
  return render(
    <RecordPage<object>
      kind="site" id="a" object="thing" home={{ href: '/', label: 'Home' }} testId="thing" record={{}} status="ready"
      breadcrumbs={() => []} header={() => ({ title: 'Thing', scope: { orgId: null }, actions: [] })}
      clearSelectionOnReselect={clearSelectionOnReselect}
      tabs={() => [
        // First, so that it is on the strip: without a layout only one tab fits, the other is under More.
        { id: 'runs', label: 'Runs', icon: null, hashKeys: ['from'], render: () => null },
        { id: 'overview', label: 'Overview', icon: null, render: () => null },
      ]}
    />,
  );
};
const HASH = '#runs/run-1&from=1&runs.page=2';
const clickRuns = () => fireEvent.click(screen.getByRole('tab', { name: 'Runs' }));

it('clears the selection and the keys of the open tab, as a history entry, and keeps the keys of its list', () => {
  open(HASH, true);
  const entries = window.history.length;
  clickRuns();
  expect(window.location.hash).toBe('#runs&runs.page=2');
  expect(window.history.length).toBe(entries + 1);
  expect(window.history.state).not.toBeNull();
  clickRuns(); // nothing is selected any more
  expect(window.history.length).toBe(entries + 1);
});

it('a click on the open tab changes nothing on a page that does not ask', () => {
  open(HASH);
  const entries = window.history.length;
  clickRuns();
  expect(window.location.hash).toBe(HASH);
  expect(window.history.length).toBe(entries);
});

it('another tab opens as ever', () => {
  open(HASH, true);
  fireEvent.click(screen.getByTestId('thing-tab-more'));
  fireEvent.click(screen.getByTestId('thing-tab-overview'));
  expect(window.location.hash).toBe('#overview&runs.page=2');
});

it('is there for a page that keeps the tab itself', () => {
  at('#runs/view=all&chat=7');
  const { result } = renderHook(() => useRecordHash());
  act(() => result.current.openTab('runs', () => ['chat'], { clearSelection: true }));
  expect(window.location.hash).toBe('#runs');
  expect(result.current.hash).toBe('runs');
});
