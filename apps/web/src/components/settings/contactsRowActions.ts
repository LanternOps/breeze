import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect } from 'vitest';

/**
 * Row-action helpers for the ContactsCard suites.
 *
 * The row actions live behind one icon menu now, so a test that wants an
 * action has to open the menu first — and an action that should NOT be offered
 * is only provable by opening the menu and finding the item missing. Both
 * directions need the same open-then-look, which is why this is shared rather
 * than copied into each suite.
 */

/** The trigger test id for a contact row's action menu. */
export function rowActionsTrigger(id: string): string {
  return `org-contacts-actions-${id}`;
}

/** The item test id for one action on a contact row. */
export function rowAction(id: string, action: string): string {
  return `org-contacts-action-${id}-${action}`;
}

/** Opens a row's action menu. */
export function openRowActions(id: string): void {
  fireEvent.click(screen.getByTestId(rowActionsTrigger(id)));
}

/**
 * Opens a row's menu and returns one of its items, retrying the press.
 *
 * A refetch re-renders the row and takes an open menu with it, so a single
 * press can land between renders and find nothing. Retrying is the honest
 * fix; a fixed sleep would only move the race.
 */
export async function findRowAction(id: string, action: string) {
  const testId = rowAction(id, action);
  await waitFor(() => {
    if (!screen.queryByTestId(testId)) openRowActions(id);
    expect(screen.getByTestId(testId)).toBeInTheDocument();
  });
  return screen.getByTestId(testId);
}

/** Opens a row's menu and presses one of its actions. */
export async function pressRowAction(id: string, action: string): Promise<void> {
  fireEvent.click(await findRowAction(id, action));
}

/**
 * Asserts a row offers no such action.
 *
 * Opens the menu so the absence is observed rather than assumed: an item that
 * was never rendered cannot be found even after the open.
 */
export async function expectNoRowAction(id: string, action: string): Promise<void> {
  const testId = rowAction(id, action);
  openRowActions(id);
  await waitFor(() => expect(screen.queryByTestId(testId)).toBeNull());
}