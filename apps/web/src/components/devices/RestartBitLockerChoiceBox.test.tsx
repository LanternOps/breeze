import '@/lib/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import RestartBitLockerChoiceBox from './RestartBitLockerChoiceBox';

describe('RestartBitLockerChoiceBox', () => {
  it('renders nothing when not visible', () => {
    const { container } = render(
      <RestartBitLockerChoiceBox checked={false} onChange={vi.fn()} visible={false} />
    );
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId('restart-bitlocker-none')).toBeNull();
  });

  it('shows the label and hint, unticked', () => {
    render(<RestartBitLockerChoiceBox checked={false} onChange={vi.fn()} visible />);
    expect(screen.getByText("Don't suspend BitLocker this time")).toBeTruthy();
    expect(
      screen.getByText(
        "If this device's patch policy suspends BitLocker before restarts, skip it for this restart. The PC may then stop at the BitLocker PIN or key prompt."
      )
    ).toBeTruthy();
    expect((screen.getByTestId('restart-bitlocker-none') as HTMLInputElement).checked).toBe(false);
  });

  it('reports ticking and unticking', () => {
    const onChange = vi.fn();
    const { rerender } = render(<RestartBitLockerChoiceBox checked={false} onChange={onChange} visible />);
    fireEvent.click(screen.getByTestId('restart-bitlocker-none'));
    expect(onChange).toHaveBeenLastCalledWith(true);

    rerender(<RestartBitLockerChoiceBox checked onChange={onChange} visible />);
    expect((screen.getByTestId('restart-bitlocker-none') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByTestId('restart-bitlocker-none'));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('can be shown locked, keeping its value', async () => {
    const onChange = vi.fn();
    render(<RestartBitLockerChoiceBox checked onChange={onChange} visible disabled />);
    const box = screen.getByTestId('restart-bitlocker-none') as HTMLInputElement;
    expect(box).toBeDisabled();
    expect(box.checked).toBe(true);
    // userEvent, not fireEvent: it honours `disabled` the way a browser does.
    await userEvent.click(box);
    expect(onChange).not.toHaveBeenCalled();
  });
});
