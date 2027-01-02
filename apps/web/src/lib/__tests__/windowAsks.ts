/**
 * For the test of a window that takes its `onClose` from `useDiscardGuard`:
 * what each way out of it does, with and without typed text.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, vi, type Mock } from 'vitest';
import { pushUrl, replaceUrl } from '@/lib/replaceUrl';
import { confirmLeave } from '@/lib/unsavedWork';

const QUESTION = 'settings-discard-dialog';

type Way = [name: string, go: () => void];
const ways = (named: string | RegExp, cancel?: () => HTMLElement): Way[] => {
  const panel = () => screen.getByRole('dialog', { name: named });
  return [
    ['Escape', () => fireEvent.keyDown(panel(), { key: 'Escape' })],
    ['a press beside the window', () => fireEvent.click(panel().parentElement!)],
    ...(cancel ? [['Cancel', () => fireEvent.click(cancel())] as Way] : []),
  ];
};

/** Whether a link, Back or a switch of the organization would ask now. The person stays. */
export function pageAsks(): boolean {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const goes = confirmLeave();
  const asked = confirm.mock.calls.length;
  confirm.mockRestore();
  expect(asked).toBe(goes ? 0 : 1);
  return !goes;
}

/** Whether the open window asks before the address goes from `#from` to `#to`, as Back does. The person stays. */
export async function hashAsks(from: string, to: string): Promise<boolean> {
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  window.history.replaceState({ index: 0 }, '');
  act(() => { replaceUrl(`#${to}`); pushUrl(`#${from}`); });
  act(() => window.history.back());
  await settle();
  const question = screen.queryByTestId(QUESTION);
  expect(window.location.hash).toBe(`#${question ? from : to}`);
  if (!question) return false;
  fireEvent.keyDown(question, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByTestId(QUESTION)).toBeNull());
  return true;
}

/** Each way out asks and closes nothing, the page asks too; Discard then closes once. */
export async function expectAsks(window: { named: string | RegExp; onClose: Mock; cancel?: () => HTMLElement }): Promise<void> {
  const { named, onClose, cancel } = window;
  for (const [name, go] of ways(named, cancel)) {
    go();
    expect(screen.queryByTestId(QUESTION), `${name} asks`).not.toBeNull();
    expect(onClose, `${name} closes nothing`).not.toHaveBeenCalled();
    // Escape in the question closes the question only.
    fireEvent.keyDown(screen.getByTestId(QUESTION), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId(QUESTION)).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
  }
  expect(pageAsks(), 'the page asks').toBe(true);
  ways(named)[0]![1]();
  await act(async () => { fireEvent.click(screen.getByTestId('settings-discard-confirm')); });
  expect(onClose).toHaveBeenCalledTimes(1);
  onClose.mockClear();
}

/** Each way out closes without a question, and the page lets go. */
export function expectClosesFreely(window: { named: string | RegExp; onClose: Mock; cancel?: () => HTMLElement }): void {
  const { named, onClose, cancel } = window;
  expect(pageAsks(), 'the page asks').toBe(false);
  ways(named, cancel).forEach(([name, go], i) => {
    go();
    expect(screen.queryByTestId(QUESTION), `${name} asks nothing`).toBeNull();
    expect(onClose, `${name} closes`).toHaveBeenCalledTimes(i + 1);
  });
  onClose.mockClear();
}

/** A request is on its way: no way out closes the window, and none asks. */
export function expectStays(window: { named: string | RegExp; onClose: Mock; cancel?: () => HTMLElement }): void {
  for (const [name, go] of ways(window.named, window.cancel)) {
    go();
    expect(screen.queryByTestId(QUESTION), `${name} asks nothing`).toBeNull();
    expect(window.onClose, `${name} closes nothing`).not.toHaveBeenCalled();
  }
}
