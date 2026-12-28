import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '../../../lib/i18n';
import { NoMatchState } from './NoMatchState';

describe('NoMatchState', () => {
  it('offers Clear filters and never the create action', () => {
    const onClearFilters = vi.fn();
    render(<NoMatchState object="scripts" onClearFilters={onClearFilters} />);
    const controls = [...screen.queryAllByRole('button'), ...screen.queryAllByRole('link')];
    expect(controls.map((c) => c.textContent)).toEqual(['Clear filters']);
    fireEvent.click(controls[0]!);
    expect(onClearFilters).toHaveBeenCalledTimes(1);
  });

  it('draws no button without a handler', () => {
    render(<NoMatchState object="scripts" />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByTestId('no-match-state')).toHaveTextContent('No scripts match');
  });

  it('names the objects', () => {
    render(<NoMatchState object="scripts" />);
    expect(screen.getByRole('heading')).toHaveTextContent('No scripts match');
  });

  it('takes the size and frame of the empty state, for a tab or a card', () => {
    render(<NoMatchState object="scripts" size="sm" variant="plain" testId="n" />);
    expect(screen.getByTestId('n')).toHaveClass('py-6');
    expect(screen.getByTestId('n')).not.toHaveClass('border-dashed');
  });
});
