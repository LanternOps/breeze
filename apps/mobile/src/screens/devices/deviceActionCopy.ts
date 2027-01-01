import type { Device } from '../../services/api';

type Target = Pick<Device, 'name' | 'status'>;

export interface ActionQuestion {
  title: string;
  message: string;
  confirm: string;
}

/**
 * The question before a device goes down, in the web's words
 * (`deviceActions.confirm` in its devices.json). In every status but online
 * the server only queues the command, and the question says so.
 */
export function deviceActionQuestion(action: 'reboot' | 'shutdown', { name, status }: Target): ActionQuestion {
  const waits = (what: string) =>
    status === 'online'
      ? ''
      : ` The device is ${status === 'maintenance' ? 'in maintenance' : 'not online'}: the ${what} is queued and runs at its next check-in.`;
  if (action === 'shutdown') {
    return {
      title: 'Shut down device',
      message: `Are you sure you want to shut down ${name}? The device will go offline and will need to be manually powered on again.${waits('shutdown')}`,
      confirm: 'Shut down',
    };
  }
  if (status === 'quarantined') {
    return {
      title: 'Reboot when online',
      message: `${name} is quarantined. The reboot is queued and runs only after somebody approves the device and it checks in again. If that takes too long, the reboot does not run.`,
      confirm: 'Reboot when online',
    };
  }
  return {
    title: 'Reboot Device',
    message: `Are you sure you want to reboot ${name}? This will temporarily disconnect the device and any active sessions.${waits('reboot')}`,
    confirm: 'Reboot',
  };
}

/** What the page says once the server took the command. */
export function deviceActionSent(
  action: 'reboot' | 'shutdown',
  { name, status }: Target
): { title: string; message: string } {
  const what = action === 'reboot' ? 'Reboot' : 'Shut down';
  return status !== 'online'
    ? { title: `${what} queued`, message: `${what} queued for ${name}.` }
    : { title: `${what} sent`, message: `${what} command sent to ${name}.` };
}
