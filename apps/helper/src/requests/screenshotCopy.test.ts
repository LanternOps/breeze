import { describe, expect, it } from 'vitest';

import de from '../locales/de-DE.json';
import en from '../locales/en.json';
import frCA from '../locales/fr-CA.json';
import frFR from '../locales/fr-FR.json';

describe('screenshot copy', () => {
  it('English says the screenshot will be sent with the message', () => {
    expect(en['requests.shot.attached']).toBe('Screenshot attached. It will be sent with your message.');
  });

  it('French gives the limit in Mo', () => {
    for (const fr of [frFR, frCA]) {
      expect(fr['requests.shot.error.too_large']).toContain('10 Mo');
      expect(fr['requests.shot.error.too_large']).not.toContain('MB');
    }
  });

  it('German states both halves of the not-sent line in full, and names the team neutrally', () => {
    expect(de['requests.shot.notSent']).toBe('Ihre Anfrage wurde gesendet. Der Screenshot wurde jedoch nicht gesendet.');
    expect(de['requests.shot.who']).toBe('Das Team von {partnerName} kann diesen Screenshot sehen.');
    expect(de['requests.shot.whoGeneric']).toBe('Ihr IT-Team kann diesen Screenshot sehen.');
  });
});
