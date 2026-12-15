import type { AssistStartRefusal, StartFailure } from '../../services/assistStart';
import type { ApiError } from '../../services/api';

export const messageLimit = 10000;

export function messageLimitCopy(message: string): string | null {
  return message.length > messageLimit ? 'Shorten your message to 10,000 characters or fewer.' : null;
}

export const chatCopy = {
  start: 'Start chat',
  send: 'Send and join',
  open: 'Open ticket',
  create: 'Create ticket',
  close: 'Close',
  retry: 'Retry',
  account: 'OS account',
  signedIn: 'Signed in now',
  message: 'Message',
  subject: 'Subject',
  loading: 'Loading accounts',
};

export function explanationSentence({ name, hostname, offline }: {
  name: string; hostname: string; offline: boolean;
}): string {
  return offline
    ? `${hostname} is offline. ${name} will see this when it is next online.`
    : `${name} gets a notification on ${hostname} and this opens as a request in Breeze Assist. A ticket is created and assigned to you.`;
}

const refusals: Record<AssistStartRefusal, string> = {
  requests_off: 'Breeze Assist requests are turned off for this device.',
  messaging_off: 'Messaging is turned off for this device.',
  agent_unsupported: 'This device needs a newer agent to start a chat.',
  no_recipient: 'No OS account has used Breeze Assist on this device in the last 30 days.',
  recipient_changed: 'The available accounts changed. Check the OS account and try again.',
  no_permission: 'You do not have permission to start a chat on this device.',
  rate_limited: 'You have started too many chats. Wait a minute and try again.',
  device_unreachable: 'This device can’t be reached right now, so nobody on it would see a request. Try again when it is back in service.',
};

export function refusalCopy(reason: AssistStartRefusal): string {
  // A newer server can send a reason this build has no sentence for.
  return refusals[reason] ?? 'Start chat is not available on this device.';
}

/** "Signed in now" never sits next to the offline sentence. */
export function accountLabel(account: { displayName: string; signedInNow?: boolean }, offline: boolean): string {
  return account.signedInNow && !offline ? `${account.displayName} · ${chatCopy.signedIn}` : account.displayName;
}

export function loadErrorCopy(error: unknown): string {
  const { statusCode, code, body } = (error ?? {}) as Partial<ApiError>;
  if (!statusCode && code !== 'bad_response') return startErrorCopy({ ok: false, reason: 'network' });
  if (statusCode === 404) return startErrorCopy({ ok: false, reason: 'not_found' });
  if (statusCode === 403 && body?.error === 'human_session_required') {
    return startErrorCopy({ ok: false, reason: 'human_session_required' });
  }
  return 'Could not load the OS accounts. Try again.';
}

export function startErrorCopy(failure: StartFailure): string {
  switch (failure.reason) {
    case 'nonce_conflict': return 'This send conflicted with an earlier request. Try sending again.';
    case 'human_session_required': return 'Sign in with a technician account to start a chat.';
    case 'not_found': return 'This device could not be found.';
    case 'network': return 'Check your connection and try again.';
    case 'error': return failure.message ?? 'Breeze Assist could not complete the request. Try again.';
    default: return refusalCopy(failure.reason);
  }
}
