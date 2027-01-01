import { describe, expect, it } from 'vitest';

import de from '../locales/de-DE.json';
import en from '../locales/en.json';
import frCA from '../locales/fr-CA.json';
import frFR from '../locales/fr-FR.json';
import itIT from '../locales/it-IT.json';
import ptBR from '../locales/pt-BR.json';
import trTR from '../locales/tr-TR.json';
import es419 from '../locales/es-419.json';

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

  it('Capture screen (#13495) says what to do in English, and every catalog has its four lines', () => {
    expect(en['requests.shot.capture']).toBe('Capture screen');
    expect(en['requests.shot.choose']).toBe('Choose what to capture. Press Esc to cancel.');
    expect(en['requests.shot.review']).toBe('Review the screenshot before sending it to your IT team.');
    expect(en['requests.shot.error.capture_failed']).toBe(
      'The screenshot could not be taken. You can paste one or add a file instead.',
    );
    const keys = ['requests.shot.capture', 'requests.shot.choose', 'requests.shot.review', 'requests.shot.error.capture_failed'] as const;
    for (const catalog of [de, es419, frCA, frFR, itIT, ptBR, trTR]) {
      for (const key of keys) {
        expect(catalog[key]).toBeTruthy();
        expect(catalog[key]).not.toBe(en[key]);
      }
    }
  });

  it('busy (#13495) is one polite English line, and every catalog has it', () => {
    expect(en['requests.shot.busy']).toBe('A screenshot is already being taken.');
    for (const catalog of [de, es419, frCA, frFR, itIT, ptBR, trTR]) {
      expect(catalog['requests.shot.busy']).toBeTruthy();
      expect(catalog['requests.shot.busy']).not.toBe(en['requests.shot.busy']);
    }
  });

  it('French names the key Échap', () => {
    for (const fr of [frFR, frCA]) expect(fr['requests.shot.choose']).toContain('Échap');
  });
});

