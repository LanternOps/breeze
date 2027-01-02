/**
 * The ticket queue's single-key shortcuts. `useQueueKeyboard` dispatches from
 * this table and the `?` cheat sheet (KeyboardShortcutsHelp) renders it, so the
 * card can never advertise a key that does nothing. `keys` are
 * `KeyboardEvent.key` values; labels live in the `common` namespace beside the
 * rest of the cheat sheet.
 */
export type QueueAction = 'next' | 'previous' | 'open' | 'back' | 'assignMe' | 'reply' | 'internal' | 'resolve' | 'toggleBulk';

export interface QueueShortcut {
  action: QueueAction;
  keys: readonly string[];
  labelKey: string;
  /** Changes a ticket: only for those who may (`tickets:write`), as the queue page does. */
  writes?: true;
}

export const QUEUE_SHORTCUTS: readonly QueueShortcut[] = [
  { action: 'next', keys: ['j', 'ArrowDown'], labelKey: 'layout.shortcuts.queue.next' },
  { action: 'previous', keys: ['k', 'ArrowUp'], labelKey: 'layout.shortcuts.queue.previous' },
  { action: 'open', keys: ['Enter', 'o'], labelKey: 'layout.shortcuts.queue.open' },
  // Dispatched ahead of the table (Escape also leaves a text field first); listed
  // here so the cheat sheet shows it.
  { action: 'back', keys: ['Escape'], labelKey: 'layout.shortcuts.queue.back' },
  { action: 'toggleBulk', keys: ['x'], labelKey: 'layout.shortcuts.queue.toggleBulk', writes: true },
  { action: 'assignMe', keys: ['a'], labelKey: 'layout.shortcuts.queue.assignMe', writes: true },
  { action: 'reply', keys: ['r'], labelKey: 'layout.shortcuts.queue.reply', writes: true },
  { action: 'internal', keys: ['n'], labelKey: 'layout.shortcuts.queue.internal', writes: true },
  { action: 'resolve', keys: ['e'], labelKey: 'layout.shortcuts.queue.resolve', writes: true },
];

/** How a key is printed on the cheat sheet. */
export function queueKeyLabel(key: string): string {
  if (key === 'ArrowDown') return '↓';
  if (key === 'ArrowUp') return '↑';
  if (key === 'Escape') return 'Esc';
  return key;
}
