import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../lib/i18n';
import { LoadingState } from './LoadingState';

const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe('LoadingState', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('draws nothing for the first 300 ms', () => {
    const { container } = render(<LoadingState layout="rows" columns={2} testId="l" />);
    expect(container).toBeEmptyDOMElement();
    wait(299);
    expect(container).toBeEmptyDOMElement();
    wait(1);
    expect(screen.getByTestId('l')).toBeInTheDocument();
  });

  it('draws rows in the given columns', () => {
    render(<LoadingState layout="rows" columns={3} rows={2} testId="l" />);
    wait(300);
    expect(screen.getAllByTestId('l-cell')).toHaveLength(6);
  });

  it('draws five rows when no count is given', () => {
    render(<LoadingState layout="rows" columns={2} testId="l" />);
    wait(300);
    expect(screen.getAllByTestId('l-cell')).toHaveLength(10);
  });

  it('draws the record, cards and block shapes', () => {
    render(
      <>
        <LoadingState layout="record" testId="r" />
        <LoadingState layout="cards" rows={4} testId="c" />
        <LoadingState layout="block" rows={2} testId="b" />
      </>,
    );
    wait(300);
    for (const part of ['header', 'tabs', 'panel']) expect(screen.getByTestId(`r-${part}`)).toBeInTheDocument();
    expect(screen.getAllByTestId('c-card')).toHaveLength(4);
    expect(screen.getAllByTestId('b-line')).toHaveLength(2);
  });

  it.each(['rows', 'record', 'cards', 'block'] as const)('%s has role status and a label', (layout) => {
    const { rerender } = render(<LoadingState layout={layout} testId="l" />);
    wait(300);
    expect(screen.getByRole('status', { name: 'Loading…' })).toBe(screen.getByTestId('l'));
    rerender(<LoadingState layout={layout} label="Loading alerts" testId="l" />);
    expect(screen.getByRole('status', { name: 'Loading alerts' })).toBeInTheDocument();
  });
});

it('a record that loads has the card its header will have, so the page does not jump', () => {
  vi.useFakeTimers();
  try {
    render(<><LoadingState layout="record" framed testId="rec-loading" /><LoadingState layout="record" testId="plain" /></>);
    act(() => void vi.advanceTimersByTime(1000));
    expect(screen.getByTestId('rec-loading-header')).toHaveClass('rounded-lg', 'border', 'bg-card', 'p-6', 'max-md:p-4', 'shadow-xs');
    expect(screen.getByTestId('plain-header')).not.toHaveClass('border');
  } finally {
    vi.useRealTimers();
  }
});
