import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import '../../../lib/i18n';
import { ErrorState } from './ErrorState';

describe('ErrorState', () => {
  it('has role alert and shows the message', () => {
    render(<ErrorState message="The queue is busy" testId="e" />);
    const el = screen.getByRole('alert');
    expect(el).toBe(screen.getByTestId('e'));
    expect(el).toHaveTextContent('This could not be loaded');
    expect(el).toHaveTextContent('The queue is busy');
  });

  it('offers Retry only when onRetry is given', () => {
    const { rerender } = render(<ErrorState testId="e" />);
    expect(screen.queryByRole('button')).toBeNull();
    const onRetry = vi.fn();
    rerender(<ErrorState testId="e" onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('e-retry')).toBeInTheDocument();
  });

  it('uses the timeout copy for kind timeout', () => {
    render(<ErrorState kind="timeout" testId="e" />);
    expect(screen.getByTestId('e')).toHaveTextContent('This took too long to load');
    expect(screen.getByTestId('e')).not.toHaveTextContent('This could not be loaded');
  });

  it('takes the caller’s title and hint in place of its own', () => {
    render(<ErrorState kind="timeout" title="The list took too long" hint="Narrow the filter." testId="e" />);
    expect(screen.getByTestId('e')).toHaveTextContent('The list took too long');
    expect(screen.getByTestId('e')).toHaveTextContent('Narrow the filter.');
    expect(screen.getByTestId('e')).not.toHaveTextContent('This took too long to load');
  });

  it('draws a compact form for a section', () => {
    render(<ErrorState size="sm" testId="e" />);
    expect(screen.getByTestId('e')).toHaveClass('text-xs');
  });
});
