import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * A built-in role cannot be changed, so "ask for it to be added to your role"
 * ends at a role without an Edit button. Both places that refuse remote desktop
 * name the way that works: clone the role, add Remote Access, give out the copy.
 */
const CLONE = {
  en: /clone/i,
  'de-DE': /klon/i,
  'es-419': /clon/i,
  'fr-CA': /clon/i,
  'fr-FR': /clon/i,
  'it-IT': /clon/i,
  'pt-BR': /clon/i,
  'tr-TR': /kopya|klon/i,
} as const;

describe.each(Object.entries(CLONE))('remote access refused by the role, %s', (locale, clone) => {
  const remote = JSON.parse(readFileSync(join(__dirname, locale, 'remote.json'), 'utf8')) as {
    connectDesktopButton: { unavailable: { remoteAccessPermission: string } };
    browserDesktop: { failed: { permission: string } };
  };
  const sentence = remote.connectDesktopButton.unavailable.remoteAccessPermission;

  it('names the permission and the way to a role that has it', () => {
    expect(sentence).toContain('remote:access');
    expect(sentence).toMatch(clone);
  });

  it('calls the permission what the role editor calls it', () => {
    const settings = JSON.parse(readFileSync(join(__dirname, locale, 'settings.json'), 'utf8')) as {
      permissionLabels: { resources: { remote: string } };
    };
    expect(sentence.toLocaleLowerCase(locale)).toContain(settings.permissionLabels.resources.remote.toLocaleLowerCase(locale));
  });

  it('reads the same at Connect and in the browser session', () => {
    expect(remote.browserDesktop.failed.permission).toBe(sentence);
  });
});
