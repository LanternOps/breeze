import { describe, expect, it } from 'vitest';
import { isProtectedSoftwareTitle } from './softwareProtectedTitles';

describe('isProtectedSoftwareTitle', () => {
  it('Breeze Agent and Breeze Assist are protected, case-insensitively', () => {
    for (const name of [
      'Breeze Agent',
      'breeze agent',
      'BREEZE AGENT (SELF-HOSTED)',
      '  Breeze Agent  ',
      'Breeze Assist',
      'breeze assist',
      // Breeze Assist's installer registers its Tauri product name.
      'Breeze Helper',
      'breeze helper',
    ]) {
      expect(isProtectedSoftwareTitle(name), name).toBe(true);
    }
  });

  it('"Breeze Agent Helper Tools" is not', () => {
    for (const name of ['Breeze Agent Helper Tools', 'Breeze', 'Breeze Assistant', 'Slack', '']) {
      expect(isProtectedSoftwareTitle(name), name).toBe(false);
    }
  });
});
