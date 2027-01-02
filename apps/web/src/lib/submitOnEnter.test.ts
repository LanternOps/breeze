import { fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { submitOnEnter } from './submitOnEnter';

function field(allowed: boolean) {
  const submit = vi.fn();
  render(createElement('input', { onKeyDown: submitOnEnter(allowed, submit) }));
  // `fireEvent` answers false when the key's own action, sending the form, was stopped.
  return { submit, press: (init: KeyboardEventInit) => fireEvent.keyDown(screen.getByRole('textbox'), init) };
}

it('confirms on Enter, once, and never sends the form around the field', () => {
  const { submit, press } = field(true);
  expect(press({ key: 'a' })).toBe(true);
  expect(submit).not.toHaveBeenCalled();
  expect(press({ key: 'Enter' })).toBe(false);
  expect(submit).toHaveBeenCalledTimes(1);
});

it('does nothing while the button beside it would be disabled', () => {
  const { submit, press } = field(false);
  expect(press({ key: 'Enter' })).toBe(false);
  expect(submit).not.toHaveBeenCalled();
});

it('leaves an Enter that ends the composition of a character alone', () => {
  const { submit, press } = field(true);
  expect(press({ key: 'Enter', isComposing: true })).toBe(true);
  expect(submit).not.toHaveBeenCalled();
});
