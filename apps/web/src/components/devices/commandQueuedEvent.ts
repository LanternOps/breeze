/** A command is sent from the page header and waits under "Queued actions" on a tab: this is how the tab hears. */
export const COMMAND_QUEUED_EVENT = 'breeze:device-command-queued';

export function announceCommandQueued(deviceId: string): void {
  window.dispatchEvent(new CustomEvent(COMMAND_QUEUED_EVENT, { detail: { deviceId } }));
}
