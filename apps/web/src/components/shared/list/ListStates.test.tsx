import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrgStore } from '../../../stores/orgStore';
import { ListSkeleton, ListStates, useDelayedFlag, type ListViewState } from './ListStates';

function setup(state: ListViewState, extra: Partial<React.ComponentProps<typeof ListStates>> = {}) {
  const props = { onRetry: vi.fn(), onClearFilters: vi.fn(), ...extra };
  render(<ListStates object="scripts" state={state} columnCount={4} testId="s" {...props} />);
  return props;
}

describe('ListSkeleton', () => {
  it('draws columnCount cells per row inside a status region', () => {
    render(<ListSkeleton columnCount={3} rows={2} testId="sk" />);
    const region = screen.getByRole('status', { name: 'Loading…' });
    expect(region).toBeInTheDocument();
    expect(screen.getAllByTestId('sk-cell')).toHaveLength(6);
  });
  it('defaults to 5 rows', () => {
    render(<ListSkeleton columnCount={2} testId="sk" />);
    expect(screen.getAllByTestId('sk-cell')).toHaveLength(10);
  });
});

describe('ListStates', () => {
  it('loading renders the skeleton once 300 ms have passed', async () => {
    setup({ kind: 'loading' });
    expect(screen.queryByTestId('s-loading')).toBeNull();
    expect(await screen.findByTestId('s-loading')).toBeInTheDocument();
    expect(screen.getAllByTestId('s-loading-cell')).toHaveLength(20);
  });

  it('empty and noMatch differ; Clear filters calls the handler', () => {
    const { rerender } = render(<ListStates object="scripts" state={{ kind: 'empty' }} columnCount={2} testId="s" />);
    expect(screen.getByTestId('s-empty')).toHaveTextContent('Nothing here yet');
    expect(screen.queryByTestId('s-clear-filters')).toBeNull();
    const onClearFilters = vi.fn();
    rerender(<ListStates object="scripts" state={{ kind: 'noMatch' }} columnCount={2} testId="s" onClearFilters={onClearFilters} />);
    expect(screen.getByTestId('s-no-match')).toHaveTextContent('No scripts match');
    fireEvent.click(screen.getByTestId('s-clear-filters'));
    expect(onClearFilters).toHaveBeenCalledTimes(1);
  });

  it('noMatch omits the button without a handler', () => {
    render(<ListStates object="scripts" state={{ kind: 'noMatch' }} columnCount={2} testId="s" />);
    expect(screen.queryByTestId('s-clear-filters')).toBeNull();
  });

  it('error shows the message and Retry calls onRetry', () => {
    const p = setup({ kind: 'error', message: 'boom from server' });
    const el = screen.getByTestId('s-error');
    expect(el).toHaveAttribute('role', 'alert');
    expect(el).toHaveTextContent('The list could not be loaded');
    expect(el).toHaveTextContent('boom from server');
    fireEvent.click(screen.getByTestId('s-retry'));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
  });

  it('timeout shows the narrowing hint and Retry', () => {
    const p = setup({ kind: 'timeout', message: 'deadline' });
    const el = screen.getByTestId('s-timeout');
    expect(el).toHaveTextContent('Narrow the filter or retry.');
    expect(el).toHaveTextContent('deadline');
    fireEvent.click(screen.getByTestId('s-retry'));
    expect(p.onRetry).toHaveBeenCalledTimes(1);
  });

  it('forbidden renders AccessDenied with the message', () => {
    setup({ kind: 'forbidden', message: 'nope' });
    expect(screen.getByTestId('s-forbidden')).toHaveTextContent('nope');
  });

  it('shows no Retry for a 400', () => {
    setup({ kind: 'error', message: 'Unknown filter field', retryable: false });
    expect(screen.getByTestId('s-error')).toHaveTextContent('Unknown filter field');
    expect(screen.queryByTestId('s-retry')).toBeNull();
  });

  it('uses the shared organization-required state', () => {
    const before = useOrgStore.getState();
    useOrgStore.setState({ organizations: [{ id: 'org-a', name: 'Org A' }] } as never);
    try {
      setup({ kind: 'orgRequired' });
      const el = screen.getByTestId('s-org-required');
      expect(el).toHaveTextContent('Select an organization');
      expect(within(el).getByRole('button', { name: 'Org A' })).toBeInTheDocument();
    } finally {
      useOrgStore.setState(before, true);
    }
  });

  it('overrides replace the defaults', () => {
    const overrides = {
      empty: <p>E</p>,
      noMatch: <p>N</p>,
      error: <p>R</p>,
      timeout: <p>T</p>,
      forbidden: <p>F</p>,
      orgRequired: <p>O</p>,
    };
    const states: ListViewState[] = [
      { kind: 'empty' },
      { kind: 'noMatch' },
      { kind: 'error', message: 'm' },
      { kind: 'timeout', message: 'm' },
      { kind: 'forbidden' },
      { kind: 'orgRequired' },
    ];
    const expected = ['E', 'N', 'R', 'T', 'F', 'O'];
    states.forEach((state, i) => {
      const { container, unmount } = render(
        <ListStates object="scripts" state={state} columnCount={2} testId="s" overrides={overrides} />,
      );
      expect(container).toHaveTextContent(expected[i]);
      expect(container.querySelector('[data-testid^="s-"]')).toBeNull();
      unmount();
    });
  });
});

describe('useDelayedFlag', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('turns true only after the delay and drops at once', () => {
    const { result, rerender } = renderHook(({ a }) => useDelayedFlag(a), { initialProps: { a: false } });
    expect(result.current).toBe(false);
    rerender({ a: true });
    act(() => void vi.advanceTimersByTime(299));
    expect(result.current).toBe(false);
    act(() => void vi.advanceTimersByTime(1));
    expect(result.current).toBe(true);
    rerender({ a: false });
    expect(result.current).toBe(false);
  });

  it('never turns true when active drops before the delay', () => {
    const { result, rerender } = renderHook(({ a }) => useDelayedFlag(a, 300), { initialProps: { a: true } });
    act(() => void vi.advanceTimersByTime(200));
    rerender({ a: false });
    act(() => void vi.advanceTimersByTime(500));
    expect(result.current).toBe(false);
  });
});
