import { describe, expect, it } from 'vitest';

import { translate } from '../i18n';
import { HOST_TEXT_KEYS, hostText } from './hostText';
import { PROMPT_LOCALES } from '@prompt-catalog/negotiate';

const rust = import.meta.glob(['../../src-tauri/src/ipc/prompt.rs', '../../src-tauri/src/ipc/message.rs'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

describe('hostText', () => {
  it('knows every text the Rust side can record on a prompt or a message card', () => {
    const prompt = rust['../../src-tauri/src/ipc/prompt.rs']!;
    const message = rust['../../src-tauri/src/ipc/message.rs']!;
    const notConnected = prompt.match(/NOT_CONNECTED: &str = "([^"]+)"/)![1]!;
    const body = prompt.slice(prompt.indexOf("pub fn message(self) -> &'static str"));
    const refusals = [...body.slice(0, body.indexOf('pub enum Dismiss')).matchAll(/=> "([^"]+)"/g)].map((m) => m[1]!);
    expect(refusals).toHaveLength(3);
    expect(message).toContain(notConnected);
    for (const text of [notConnected, ...refusals]) expect(HOST_TEXT_KEYS, text).toHaveProperty([text]);
    expect(Object.keys(HOST_TEXT_KEYS)).toHaveLength(5);
  });

  it('still knows the sentence an older Assist used for a missing connection', () => {
    const older = "Not connected to your IT provider's agent. Try again in a moment.";
    expect(rust['../../src-tauri/src/ipc/prompt.rs']).not.toContain(older);
    expect(hostText(older, 'de-DE', 'prompt.error.send')).toBe(translate('prompt.error.notConnected', 'de-DE'));
  });

  it('translates a known text, keeps an unknown one, and uses the fallback for anything else', () => {
    const known = Object.keys(HOST_TEXT_KEYS);
    for (const locale of PROMPT_LOCALES.filter((l) => l !== 'en')) {
      for (const text of known) expect(hostText(text, locale, 'prompt.error.send'), locale).not.toBe(text);
    }
    expect(hostText('toString', 'de-DE', 'prompt.error.send')).toBe('toString');
    expect(hostText(new Error('x'), 'en', 'prompt.error.send')).toBe("Couldn't send your choice. Please try again.");
    expect(hostText('', 'en', 'prompt.error.send')).toBe("Couldn't send your choice. Please try again.");
  });
});
