/** Fired on `window` when something outside the bell changed the caller's
 *  notification rows (for example, opening a thread marks its replies read).
 *  The bell refetches; the event carries nothing. */
export const NOTIFICATIONS_CHANGED_EVENT = 'breeze:notifications-changed';

export function announceNotificationsChanged(): void {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED_EVENT));
}
