import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

  it('a switch that is off for now keeps the focus, says so, and a press does nothing', async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const { rerender } = render(<Switch checked onToggle={onToggle} ariaLabel="Night mode" />);
    const box = screen.getByRole('switch', { name: 'Night mode' });
    expect(box).not.toHaveAttribute('aria-disabled');
    await user.tab();
    expect(box).toHaveFocus();

    rerender(<Switch checked onToggle={onToggle} ariaLabel="Night mode" ariaDisabled />);
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute('aria-disabled', 'true');
    expect(box).toHaveClass('cursor-not-allowed', 'opacity-50');
    await user.keyboard('{Enter} ');
    await user.click(box);
    expect(onToggle).not.toHaveBeenCalled();

    box.blur();
    await user.tab();
    expect(box).toHaveFocus();
  });
});
