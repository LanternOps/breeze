import type { MessageKey } from '../i18n';
import type { RequestSummary } from './requestsStore';

/*
 * The three states a person sees (spec §3.5). The server maps the ticket
 * status (`new`, `open`, `on_hold` → open; `pending` → waiting; `resolved`,
 * `closed` → done); anything else reads as Open.
 */

const KEYS: Record<RequestSummary['state'], MessageKey> = {
  open: 'requests.state.open',
  waiting: 'requests.state.waiting',
  done: 'requests.state.done',
};

export function stateLabelKey(state: RequestSummary['state']): MessageKey {
  return KEYS[state] ?? KEYS.open;
}

/** The modifier class for the state pill (`ws-request-state-<state>`). */
export function stateClass(state: RequestSummary['state']): string {
  return `ws-request-state ws-request-state-${state in KEYS ? state : 'open'}`;
}
