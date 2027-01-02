import { expect } from 'vitest';

/** A button that works keeps the focus: it says that it is off, and is not `disabled`, which would drop it. */
export function expectWaiting(button: HTMLElement): void {
  expect(button).toBeEnabled();
  expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(button).toHaveFocus();
}

/** The work has ended and the next press counts. */
export function expectReady(button: HTMLElement): void {
  expect(button).toBeEnabled();
  expect(button).not.toHaveAttribute('aria-disabled', 'true');
}

/** An answer that comes when the test says so. */
export function held<T>(): { promise: Promise<T>; answer: (value: T) => void } {
  let answer!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { answer = resolve; });
  return { promise, answer };
}
