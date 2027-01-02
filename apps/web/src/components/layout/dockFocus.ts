/** Heard by `DockShell`. */
export const DOCK_FOCUS_EVENT = 'breeze:dock-focus';

/**
 * The person asked to be in the tool that the dock shows: its first field takes
 * the focus. Call it after the store has opened the tool, and not when it did
 * not: another tool may be there. Nothing happens while the dock is closed, and
 * a person who went on meanwhile is left where they are.
 */
export function requestDockFocus(): void {
  window.dispatchEvent(new Event(DOCK_FOCUS_EVENT));
}
