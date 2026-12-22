import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import {
  TypedCountConfirm,
  needsTypedCount,
  typedCountMatches,
  TYPED_CONFIRM_THRESHOLD,
} from './TypedCountConfirm';

function Harness({ count }: { count: number }) {
  const [value, setValue] = useState('');
  return (
    <div>
      <TypedCountConfirm
        count={count}
        value={value}
        onChange={setValue}
        label="Type the count"
        testId="typed-count"
      />
      <button type="button" disabled={!typedCountMatches(count, value)}>
        Confirm
      </button>
    </div>
  );
}

describe('TypedCountConfirm', () => {
  it('asks for the count at 10', () => {
    expect(TYPED_CONFIRM_THRESHOLD).toBe(10);
    expect(needsTypedCount(10)).toBe(true);
    render(<Harness count={10} />);
    expect(screen.getByTestId('typed-count')).toBeTruthy();
    expect(screen.getByLabelText('Type the count')).toBeTruthy();
  });

  it('not at 9', () => {
    expect(needsTypedCount(9)).toBe(false);
    expect(typedCountMatches(9, '')).toBe(true);
    render(<Harness count={9} />);
    expect(screen.queryByTestId('typed-count')).toBeNull();
    expect((screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('enables confirm only on the exact count', () => {
    render(<Harness count={12} />);
    const input = screen.getByTestId('typed-count');
    const button = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    for (const wrong of ['1', '11', '121', ' 1 2 ', 'abc']) {
      fireEvent.change(input, { target: { value: wrong } });
      expect(button.disabled).toBe(true);
    }
    fireEvent.change(input, { target: { value: '12' } });
    expect(button.disabled).toBe(false);
    fireEvent.change(input, { target: { value: ' 12 ' } });
    expect(button.disabled).toBe(false);
  });

  it('puts the label on its own line above the input', () => {
    render(<Harness count={12} />);
    // The label text is a block, so the input sits under it with its top margin instead of touching it.
    expect(screen.getByText('Type the count')).toHaveClass('block');
    expect(screen.getByTestId('typed-count')).toHaveClass('mt-1');
  });
});
