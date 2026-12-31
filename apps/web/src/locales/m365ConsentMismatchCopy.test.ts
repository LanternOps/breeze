// The Microsoft 365 "consent session could not be verified" page is also
// what a browser sees when a stray callback link does not match the consent
// it has in flight. That consent is still alive (its cookie is kept), so the
// copy must not tell the user only to start over: it points them to the tab
// where the sign-in is still open first, in every locale.
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const localesDir = dirname(fileURLToPath(import.meta.url));
const locales = readdirSync(localesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
const KEYS = ['m365CustomerGraphRead', 'm365CustomerGraphActions'] as const;

/** The earlier copy, which only said to start again. */
const START_AGAIN_ONLY = new Set([
  'The consent session could not be verified. Start consent again.',
  'No se pudo verificar la sesión de consentimiento. Iníciala nuevamente.',
  'Impossibile verificare la sessione di consenso. Avvia di nuovo il consenso.',
  'Não foi possível verificar a sessão de consentimento. Inicie o consentimento novamente.',
  'Die Zustimmungssitzung konnte nicht verifiziert werden. Starten Sie die Zustimmung erneut.',
  'La session de consentement n’a pas pu être vérifiée. Redémarrez le consentement.',
  'İzin oturumu doğrulanamadı. Onaylamayı yeniden başlatın.',
]);

function mismatchCopy(locale: string, card: string): string {
  const json = JSON.parse(readFileSync(join(localesDir, locale, 'integrations.json'), 'utf8'));
  return json[card].errors.consent_state_mismatch as string;
}

describe('Microsoft 365 consent mismatch copy', () => {
  it('covers all eight locales', () => {
    expect(locales).toHaveLength(8);
  });

  it.each(locales)('%s: points to a sign-in still open in another tab before saying to start again', (locale) => {
    for (const card of KEYS) {
      const copy = mismatchCopy(locale, card);
      expect(START_AGAIN_ONLY.has(copy), `${locale} ${card}`).toBe(false);
      expect(copy).toBe(mismatchCopy(locale, KEYS[0]));
      if (locale !== 'en') expect(copy).not.toBe(mismatchCopy('en', card));
    }
    if (locale === 'en') expect(mismatchCopy('en', KEYS[0])).toContain('another tab');
  });
});
