import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// #13647: only the Linux agent reports `no_display_session`, and RDP is not how
// a Linux desktop session is started, so no locale may point the user at RDP.
const dir = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name);

describe('remote:connectDesktopButton.unavailable.noDisplaySession copy (#13647)', () => {
  it.each(locales)('%s does not tell a Linux user to log in via RDP', (locale) => {
    const remote = JSON.parse(readFileSync(join(dir, locale, 'remote.json'), 'utf8'));
    const copy = remote.connectDesktopButton.unavailable.noDisplaySession as string;
    expect(copy.length).toBeGreaterThan(0);
    expect(copy, locale).not.toMatch(/\bRDP\b/i);
  });
});
