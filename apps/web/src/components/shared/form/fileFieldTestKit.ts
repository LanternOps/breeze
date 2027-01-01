import { expect } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

/** jsdom loads no stylesheet: without this rule a `hidden` input would count as reachable. */
export function loadHiddenClass(): () => void {
  const style = document.createElement('style');
  style.textContent = '.hidden { display: none; }';
  document.head.append(style);
  return () => style.remove();
}

/** Tabs to the file input, as a person without a mouse does, and chooses `file` there. */
export async function chooseFileByKeyboard(testId: string, file: File): Promise<void> {
  const user = userEvent.setup();
  const input = screen.getByTestId(testId) as HTMLInputElement;
  for (let i = 0; i < 20 && document.activeElement !== input; i += 1) await user.tab();
  expect(input).toHaveFocus();
  expect(input).toBeVisible();
  await user.upload(input, file);
}

export function csvFile(text: string, name = 'rows.csv', type = 'text/csv'): File {
  const file = new File([text], name, { type });
  Object.defineProperty(file, 'text', { value: () => Promise.resolve(text) });
  return file;
}
