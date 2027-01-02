import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LoadErrorState } from './LoadErrorState';

describe('LoadErrorState', () => {
  it('offers Retry for a failure that can pass, with what failed and the server message', () => {
    const onRetry = vi.fn();
    render(<LoadErrorState error={{ kind: 'error', message: 'Database is down', retryable: true }} onRetry={onRetry} title="The assets could not be loaded" testId="x" />);
    expect(screen.getByTestId('x')).toHaveTextContent('The assets could not be loaded');
    expect(screen.getByTestId('x')).toHaveTextContent('Database is down');
    fireEvent.click(screen.getByTestId('x-retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('offers no Retry for a request that would fail again', () => {
    render(<LoadErrorState error={{ kind: 'error', retryable: false }} onRetry={vi.fn()} title="Failed" testId="x" />);
    expect(screen.queryByTestId('x-retry')).toBeNull();
  });

  it('says that access was refused, without the server message', () => {
    render(<LoadErrorState error={{ kind: 'forbidden', message: 'devices:read', retryable: false }} onRetry={vi.fn()} title="Failed" testId="x" />);
    expect(screen.getByTestId('x')).toHaveTextContent('Access denied');
    expect(screen.getByTestId('x')).not.toHaveTextContent('devices:read');
    expect(screen.queryByTestId('x-retry')).toBeNull();
  });
});
