import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FilterToggle } from './FilterToggle';

describe('FilterToggle', () => {
  it('is a labelled checkbox carrying the test id, and reports the next value', () => {
    const onChange = vi.fn();
    render(<FilterToggle label="Unread replies" checked={false} onChange={onChange} data-testid="unread" />);
    const box = screen.getByRole('checkbox', { name: 'Unread replies' });
    expect(box).toBe(screen.getByTestId('unread'));
    expect(box).not.toBeChecked();
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('shows the applied state on the chip and reports clearing it', () => {
    const onChange = vi.fn();
    render(<FilterToggle label="Show merged" checked onChange={onChange} data-testid="merged" />);
    const box = screen.getByTestId('merged');
    expect(box).toBeChecked();
    expect(box.closest('label')).toHaveAttribute('data-applied', 'true');
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('cannot be changed when disabled', () => {
    render(<FilterToggle label="Mine" checked={false} onChange={vi.fn()} disabled />);
    expect(screen.getByRole('checkbox', { name: 'Mine' })).toBeDisabled();
  });
});
