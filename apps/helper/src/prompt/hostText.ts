import { translate, type MessageKey } from '../i18n';

/*
 * What the Rust side says went wrong reaches a card or the Notifications tab
 * as a fixed English text (`ipc/prompt.rs` NOT_CONNECTED and
 * `ActionRefusal::message`, `ipc/message.rs` submit_ack). These are all of
 * them, so they can be shown in the person's language; hostText.test.ts reads
 * the Rust files and fails when one is added or reworded.
 */
export const HOST_TEXT_KEYS: Readonly<Record<string, MessageKey>> = {
  "Not connected to your IT team's agent. Try again in a moment.": 'prompt.error.notConnected',
  // The same text as an older Assist wrote it.
  "Not connected to your IT provider's agent. Try again in a moment.": 'prompt.error.notConnected',
  'This notification is no longer active.': 'prompt.error.inactive',
  'That choice is not available.': 'prompt.error.unavailable',
  'Your earlier choice is still being sent.': 'prompt.error.sending',
};

/**
 * `err` in `locale`: a known Rust text translated, an unknown one as it is,
 * and `fallback` for anything that is not a text (an Error, an empty string).
 */
export function hostText(err: unknown, locale: string | null | undefined, fallback: MessageKey): string {
  if (typeof err !== 'string' || !err) return translate(fallback, locale);
  return Object.prototype.hasOwnProperty.call(HOST_TEXT_KEYS, err) ? translate(HOST_TEXT_KEYS[err]!, locale) : err;
}
