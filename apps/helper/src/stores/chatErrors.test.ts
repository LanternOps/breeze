import { describe, expect, it } from 'vitest';

import rust from '../../src-tauri/src/lib.rs?raw';
import { englishCatalog } from '../i18n';
import { CHAT_ERROR_KINDS, thrownErrorKind } from './chatErrors';

/** A Rust string constant: a trailing backslash joins the next line without its indent. */
function rustConst(name: string): string {
  const hit = new RegExp(`const ${name}: &str =\\s*"((?:[^"\\\\]|\\\\[\\s\\S])*)"`).exec(rust);
  expect(hit, name).not.toBeNull();
  return hit![1]!.replace(/\\\n\s*/g, '');
}

describe('the sentences Rust returns are recognised', () => {
  it.each([
    ['GENERIC_CONNECT_ERROR', 'network'],
    ['CERTIFICATE_CONNECT_ERROR', 'secure'],
    ['CLIENT_CERTIFICATE_REJECTED_ERROR', 'secure'],
    ['HELPER_TOKEN_UNAVAILABLE', 'agent'],
  ])('%s is %s', (name, kind) => {
    expect(thrownErrorKind(rustConst(name))).toBe(kind);
  });

  it.each(['Breeze Assist requires the Breeze agent.', 'Agent configuration is corrupt.'])('%s is agent', (start) => {
    expect(rust).toContain(`"${start}`);
    expect(thrownErrorKind(start)).toBe('agent');
  });
});

it('every kind has words', () => {
  for (const kind of CHAT_ERROR_KINDS) expect(englishCatalog).toHaveProperty([`chat.error.${kind}`]);
});
