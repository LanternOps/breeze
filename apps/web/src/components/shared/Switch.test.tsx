import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Switch } from './Switch';

describe('Switch', () => {
  it('Switch renders role=switch with aria-checked and calls onToggle; disabled does not', () => {
    const onToggle = vi.fn();
    const { rerender } = render(<Switch checked onToggle={onToggle} testId="sw" ariaLabel="Enable thing" />);

    const sw = screen.getByRole('switch', { name: 'Enable thing' });
    expect(sw).toHaveAttribute('aria-checked', 'true');
    expect(sw).toHaveAttribute('data-testid', 'sw');
    fireEvent.click(sw);
    expect(onToggle).toHaveBeenCalledTimes(1);

    rerender(<Switch checked={false} onToggle={onToggle} testId="sw" ariaLabel="Enable thing" />);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('switch'));
    expect(onToggle).toHaveBeenCalledTimes(2);

    const onDisabledToggle = vi.fn();
    rerender(<Switch checked={false} onToggle={onDisabledToggle} testId="sw" ariaLabel="Enable thing" disabled />);
    const disabledSw = screen.getByRole('switch');
    expect(disabledSw).toBeDisabled();
    fireEvent.click(disabledSw);
    expect(onDisabledToggle).not.toHaveBeenCalled();
  });
});
