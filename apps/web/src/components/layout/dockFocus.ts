/** Heard by `DockShell`. */
export const DOCK_FOCUS_EVENT = 'breeze:dock-focus';

/**
 * The person asked to be in the tool that the dock shows: its first field takes
 * the focus. Call it after the store that opens the tool. Nothing happens while
 * the dock is closed, and a person who went on meanwhile is left where they are.
 */
export function requestDockFocus(): void {
  window.dispatchEvent(new Event(DOCK_FOCUS_EVENT));
}
