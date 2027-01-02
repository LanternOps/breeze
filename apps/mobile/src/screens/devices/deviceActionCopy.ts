import type { Device, DeviceActionAnswer } from '../../services/api';
import { NO_ANSWER_STATUSES } from '../tickets/saveFailure';

export type PageAction = 'reboot' | 'shutdown' | 'wake';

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

export interface ActionResult {
  state: 'sent' | 'waiting' | 'unclear' | 'cancelled' | 'failed';
  title: string;
  message: string;
}

const WORDS = {
  reboot: { title: 'Reboot', noun: 'reboot' },
  shutdown: { title: 'Shut down', noun: 'shutdown' },
  wake: { title: 'Wake', noun: 'wake' },
};

const LOOK_FIRST = 'Look at the device before you send it again.';

/** What became of a command, in the words of the server's answer and not of the status on screen. */
export function deviceActionResult(
  action: PageAction,
  name: string,
  { delivery, deliverBy, cancelReason }: Pick<DeviceActionAnswer, 'delivery' | 'deliverBy' | 'cancelReason'>
): ActionResult {
  const { title, noun } = WORDS[action];
  switch (delivery) {
    case 'delivered':
    // Connected, and seconds from its next check-in, which takes the command.
    case 'queued_live':
      return { state: 'sent', title: `${title} sent`, message: `${title} command sent to ${name}.` };
    case 'queued_offline': {
      const expires = deliverBy ? ` It expires ${new Date(deliverBy).toLocaleString()}.` : '';
      return {
        state: 'waiting',
        title: `${title} waits`,
        message: `The ${noun} has not reached ${name} yet. It waits and runs when the device is back.${expires}`,
      };
    }
    case 'cancelled':
      return {
        state: 'cancelled',
        title: `${title} cancelled`,
        message: `The ${noun} was not sent to ${name}: the command was cancelled${cancelReason ? ` (${cancelReason})` : ''}.`,
      };
    default:
      return {
        state: 'unclear',
        title: 'Not clear',
        message: `The server took the command, but it is not clear whether the ${noun} reached ${name}. ${LOOK_FIRST}`,
      };
  }
}

/**
 * Whether a request ended without an answer about the command: it timed out,
 * the connection broke, or a gateway gave up. The server may have carried it out.
 */
function withoutAnswer(reason: unknown): boolean {
  const { statusCode, code } = (reason ?? {}) as { statusCode?: unknown; code?: unknown };
  if (typeof statusCode === 'number') return NO_ANSWER_STATUSES.has(statusCode);
  // The app's own refusals carry a code, such as a request of an ended session.
  return typeof code !== 'string';
}

/** What to say when sending a command threw. Only for the sending itself, not for a read before it. */
export function deviceActionFailed(action: PageAction, name: string, reason: unknown, friendly?: string | null): ActionResult {
  if (withoutAnswer(reason)) {
    return {
      state: 'unclear',
      title: 'Not clear',
      message: `No answer came back, so it is not known whether the ${WORDS[action].noun} reached ${name}. ${LOOK_FIRST}`,
    };
  }
  const message = friendly || (reason as { message?: string } | null)?.message || 'Could not send command.';
  return { state: 'failed', title: 'Failed', message: `${name}: ${message}` };
}
