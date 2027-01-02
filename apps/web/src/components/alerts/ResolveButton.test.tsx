import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ResolveButton from './ResolveButton';

describe('ResolveButton', () => {
  const draw = (disabled: boolean) => {
    const onResolve = vi.fn();
    const openRow = vi.fn();
    const ui = (off: boolean) => <div onClick={openRow}><ResolveButton alertTitle="Disk full" look="row" disabled={off} onResolve={onResolve} /></div>;
    const { rerender } = render(ui(disabled));
    return { onResolve, openRow, button: screen.getByRole('button'), set: (off: boolean) => rerender(ui(off)) };
  };

  it('keeps the focus while its row saves, asks nothing, and does not open the alert', () => {
    const { onResolve, openRow, button, set } = draw(false);
    button.focus();
    set(true);
    expect(button).toHaveFocus();
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(button);
    expect(onResolve).not.toHaveBeenCalled();
    expect(openRow).not.toHaveBeenCalled();
  });

  it('asks when it is free, and does not open the alert either', () => {
    const { onResolve, openRow, button } = draw(false);
    expect(button).not.toHaveAttribute('aria-disabled');
    fireEvent.click(button);
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(openRow).not.toHaveBeenCalled();
  });
});
